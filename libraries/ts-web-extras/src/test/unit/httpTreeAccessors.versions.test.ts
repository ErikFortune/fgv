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
import { Logging, type Result } from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';
import { HttpTreeAccessors } from '../../packlets/file-tree';

// The jsdom environment has no `Response`.
function textResponse(text: string, init?: { status: number }): Response {
  const status = init?.status ?? 200;
  return {
    ok: status < 400,
    status,
    statusText: '',
    text: async () => text,
    json: async () => JSON.parse(text)
  } as unknown as Response;
}

function jsonResponse(value: unknown, init?: { status: number }): Response {
  return textResponse(JSON.stringify(value), init);
}

/**
 * A minimal storage server that supports versions, following the contract of the
 * `@fgv/ts-http-storage` routes over `FsStorageProvider`. Versions are `v1`, `v2`, ...
 * across all files. The tests at the end of this file run against the real routes.
 */
class VersionedServer {
  public readonly files: Map<string, { contents: string; version: string }> = new Map();
  public readonly writes: string[] = [];
  /** Every contents this server has stored, in order. */
  public readonly stored: string[] = [];
  /** Every request this server received, as `METHOD path`. */
  public readonly requests: string[] = [];
  /** When set, may answer a request instead of the server. */
  public intercept: ((method: string, path: string) => Response | undefined) | undefined;
  private _next: number = 1;

  public stopIntercepting(): void {
    this.intercept = undefined;
  }

  public put(path: string, contents: string): void {
    this.stored.push(contents);
    this.files.set(path, { contents, version: `v${this._next++}` });
  }

  public contentsOf(path: string): string | undefined {
    return this.files.get(path)?.contents;
  }

  public readonly fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input.toString());
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : {};
    const path: string = body.path ?? url.searchParams.get('path') ?? '';
    this.requests.push(`${method} ${path || url.pathname}`);
    const intercepted = this.intercept?.(method, path || url.pathname);
    if (intercepted) {
      return intercepted;
    }
    if (url.pathname === '/sync') {
      return jsonResponse({ synced: 0 });
    }
    if (url.pathname === '/tree/children') {
      const children = [...this.files.keys()].map((p) => ({ path: p, name: p.slice(1), type: 'file' }));
      return jsonResponse({ path, children, versioned: true });
    }
    const current = this.files.get(path);
    if (method === 'GET') {
      return current
        ? jsonResponse({ path, ...current })
        : jsonResponse({ error: 'not found' }, { status: 404 });
    }
    const ifVersion = method === 'PUT' ? body.ifVersion : url.searchParams.get('ifVersion');
    this.writes.push(`${method} ${path} ${ifVersion}`);
    if (method === 'PUT' && body.contents === current?.contents) {
      // Contents that are already stored are not a conflict, and keep their version.
      return jsonResponse({ path, ...current });
    }
    if (method === 'DELETE' && current === undefined) {
      return jsonResponse({ deleted: false });
    }
    if (ifVersion !== (current?.version ?? null)) {
      return VersionedServer.conflict(current?.version ?? null);
    }
    if (method === 'DELETE') {
      this.files.delete(path);
      return jsonResponse({ deleted: true });
    }
    this.put(path, body.contents);
    return jsonResponse({ path, ...this.files.get(path) });
  };

  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  public static conflict(currentVersion: string | null): Response {
    return jsonResponse({ error: 'changed', code: 'version-conflict', currentVersion }, { status: 409 });
  }

  public async open(
    params?: Partial<Parameters<typeof HttpTreeAccessors.fromHttp>[0]>
  ): Promise<HttpTreeAccessors> {
    return (
      await HttpTreeAccessors.fromHttp({
        baseUrl: 'http://localhost',
        fetchImpl: this.fetchImpl,
        mutable: true,
        ...params
      })
    ).orThrow();
  }
}

describe('HttpTreeAccessors with a versioned server', () => {
  let server: VersionedServer;

  beforeEach(() => {
    server = new VersionedServer();
    server.put('/a.json', 'a');
    server.put('/b.json', 'b');
  });

  describe('versions', () => {
    test('sends the loaded version, then the version each save returned', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      tree.saveFileContents('/a.json', 'a2').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1', 'PUT /a.json v3']);
      expect(server.contentsOf('/a.json')).toBe('a2');
    });

    test('tracks versions of files in subdirectories', async () => {
      const listing: Record<string, unknown> = {
        '/': { path: '/', versioned: true, children: [{ path: '/d', name: 'd', type: 'directory' }] },
        '/d': { path: '/d', versioned: true, children: [{ path: '/d/x.json', name: 'x.json', type: 'file' }] }
      };
      server.put('/d/x.json', 'x');
      server.intercept = (method, path) => (path in listing ? jsonResponse(listing[path]) : undefined);
      const tree = await server.open();
      tree.saveFileContents('/d/x.json', 'x1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /d/x.json v3']);
    });

    test('tracks a file named by a relative path under its absolute path', async () => {
      const tree = await server.open();
      tree.saveFileContents('a.json', 'a1').orThrow();
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1']);
      tree.deleteFile('a.json').orThrow();
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1', 'DELETE /a.json v3']);
    });

    test('lists a file in conflict once, however its path was written', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.saveFileContents('a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json/);
      tree.saveFileContents('a.json', 'more').orThrow();
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(await tree.overwriteConflict('a.json')).toSucceedWith('/a.json');
      expect(tree.getDirtyPaths()).toEqual([]);
      expect(server.contentsOf('/a.json')).toBe('more');
    });

    test('creates a new file only if it does not exist on the server', async () => {
      const tree = await server.open();
      tree.saveFileContents('/new.json', 'mine').orThrow();
      server.put('/new.json', 'theirs');
      expect(await tree.syncToDisk()).toFailWith(/changed on the server.*\/new\.json/i);
      expect(server.writes).toEqual(['PUT /new.json null']);
      expect(server.contentsOf('/new.json')).toBe('theirs');
    });

    test('deletes with the known version, and recreates as a new file', async () => {
      const tree = await server.open();
      tree.deleteFile('/a.json').orThrow();
      tree.saveFileContents('/a.json', 'again').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(await tree.syncToDisk()).toSucceed();
      tree.deleteFile('/a.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['DELETE /a.json v1', 'PUT /a.json null', 'DELETE /a.json v3']);
      expect(server.files.has('/a.json')).toBe(false);
    });

    test('does not ask the server to delete a file it never had', async () => {
      const tree = await server.open();
      tree.saveFileContents('/new.json', 'n').orThrow();
      tree.deleteFile('/new.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual([]);
      expect(tree.isDirty()).toBe(false);
    });

    test('sends no versions to a server that does not support them', async () => {
      const urls: string[] = [];
      const bodies: unknown[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(input.toString());
        const isList = url.pathname === '/tree/children';
        if (init?.method === 'PUT') {
          bodies.push(JSON.parse(init.body as string));
        }
        urls.push(url.toString());
        const children = [{ path: '/data.json', name: 'data.json', type: 'file' }];
        return jsonResponse(isList ? { path: '/', children } : { path: '/data.json', contents: 'x' });
      };
      const tree = (
        await HttpTreeAccessors.fromHttp({ baseUrl: 'http://localhost', fetchImpl, mutable: true })
      ).orThrow();
      tree.saveFileContents('/data.json', 'y').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      tree.deleteFile('/data.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(bodies).toEqual([{ path: '/data.json', contents: 'y' }]);
      expect(urls.join()).not.toContain('ifVersion');
    });
  });

  describe('without a prefix', () => {
    test('finds only absolute paths, as the base tree does', async () => {
      const tree = await server.open();
      expect(tree.getItem('')).toFailWith(/not found/);
      expect(tree.getChildren('')).toFailWith(/not found/);
      expect(tree.getChildren('/')).toSucceedAndSatisfy((children) =>
        expect(children.length).toBeGreaterThan(0)
      );
      expect(tree.deleteDirectory('/')).toFailWith(/invalid directory path/);
    });
  });

  describe('with a prefix', () => {
    test('saves and deletes under the server path, with the loaded version', async () => {
      const tree = await server.open({ prefix: '/app' });
      expect(tree.getFileContents('/app/a.json')).toSucceedWith('a');
      tree.saveFileContents('a.json', 'a1').orThrow();
      tree.saveFileContents('/app/b.json', 'b1').orThrow();
      tree.saveFileContents('/app/d/c.json', 'c').orThrow();
      expect(tree.getDirtyPaths()).toEqual(['/app/a.json', '/app/b.json', '/app/d/c.json']);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1', 'PUT /b.json v2', 'PUT /d/c.json null']);
      tree.deleteFile('b.json').orThrow();
      expect(tree.getDirtyPaths()).toEqual(['/app/b.json']);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes[3]).toBe('DELETE /b.json v4');
      expect(tree.isDirty()).toBe(false);

      const reloaded = await server.open({ prefix: '/app/' });
      expect(reloaded.getFileContents('/app/a.json')).toSucceedWith('a1');
      expect(reloaded.getFileContents('a.json')).toSucceedWith('a1');
      expect(reloaded.getItem('/app/b.json')).toFail();
      expect(reloaded.getItem('/app/app/a.json')).toFail();
    });

    test('reports and resolves a conflict by its path in the tree', async () => {
      const onConflict = jest.fn();
      const tree = await server.open({ prefix: '/app', onConflict });
      server.put('/a.json', 'newer');
      tree.saveFileContents('a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/changed on the server: \/app\/a\.json$/);
      expect(tree.getConflicts()).toEqual([{ path: '/app/a.json', currentVersion: 'v3' }]);
      expect(onConflict).toHaveBeenCalledWith({ path: '/app/a.json', currentVersion: 'v3' });
      expect(await tree.overwriteConflict('a.json')).toSucceedWith('/app/a.json');
      expect(server.contentsOf('/a.json')).toBe('mine');
      expect(server.writes).toEqual(['PUT /a.json v1', 'PUT /a.json v3']);
    });

    test('checks an earlier save at the server path', async () => {
      const tree = await server.open({ prefix: '/app' });
      tree.saveFileContents('/app/a.json', 'abandoned').orThrow();
      server.intercept = (method) => {
        if (method !== 'PUT') {
          return undefined;
        }
        server.stopIntercepting();
        return textResponse('session expired', { status: 401 });
      };
      expect(await tree.syncToDisk()).toFailWith(/sync \/app\/a\.json: HTTP 401/);
      tree.deleteFile('/app/a.json').orThrow();
      server.requests.splice(0);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.requests).toEqual(['GET /a.json', 'DELETE /a.json', 'POST /sync']);
      expect(server.files.has('/a.json')).toBe(false);
    });

    test('refuses to save or delete a file outside the prefix', async () => {
      const tree = await server.open({ prefix: '/app' });
      expect(tree.saveFileContents('/a.json', 'x')).toFailWith(/\/a\.json: not under \/app/);
      expect(tree.deleteFile('/a.json')).toFailWith(/\/a\.json: not under \/app/);
      expect(tree.isDirty()).toBe(false);
    });

    test('has the prefix directory, and nothing outside it, when the server has no files', async () => {
      server.files.clear();
      const tree = await server.open({ prefix: '/app' });
      expect(tree.getItem('/app')).toSucceedAndSatisfy((item) => expect(item.type).toBe('directory'));
      expect(tree.getChildren('/app')).toSucceedWith([]);
      expect(tree.getItem('/')).toFailWith(/\/: not found/);
      expect(tree.getChildren('/')).toFailWith(/\/: not found/);
      expect(tree.getItem('/app/nope.json')).toFailWith(/not found/);
      expect(tree.getChildren('/app/nope')).toFailWith(/not found/);
      expect(tree.getAtomicWriteCapabilities('/app')).toSucceedAndSatisfy((capabilities) =>
        expect(capabilities.atomicReplace).toBe(true)
      );
      expect(tree.getAtomicWriteCapabilities('/')).toFailWith(/\/: not found/);
      expect(tree.getAtomicWriteCapabilities('/app/nope')).toFailWith(/not found/);

      const root = FileTree.FileTree.create(tree).orThrow().getDirectory('').orThrow();
      if (!FileTree.isMutableDirectoryItem(root)) {
        throw new Error('expected a mutable directory');
      }
      expect(root.absolutePath).toBe('/app');
      expect(root.createChildFile('x.json', 'x')).toSucceed();
      expect(tree.getChildren('/app')).toSucceedAndSatisfy((children) =>
        expect(children.map((child) => child.absolutePath)).toEqual(['/app/x.json'])
      );
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /x.json null']);
      expect(tree.getItem('/')).toFail();
    });

    test('never syncs the entry that builds the empty prefix directory', async () => {
      server.files.clear();
      const tree = await server.open({ prefix: '/app' });
      expect(tree.getDirtyPaths()).toEqual([]);
      expect(tree.isDirty()).toBe(false);
      expect(tree.getChildren('/app')).toSucceedWith([]);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual([]);
    });

    test('has the prefix directory in a read-only tree with no files', async () => {
      server.files.clear();
      const tree = await server.open({ prefix: '/app', mutable: false });
      expect(tree.getChildren('/app')).toSucceedWith([]);
      expect(tree.getAtomicWriteCapabilities('/app')).toSucceedAndSatisfy((capabilities) =>
        expect(capabilities.atomicReplace).toBe(false)
      );
    });

    test('looks up a child of the empty prefix directory, and nothing outside it', async () => {
      server.files.clear();
      const tree = await server.open({ prefix: '/app' });
      const root = FileTree.FileTree.create(tree).orThrow().getDirectory('').orThrow();
      if (!(root instanceof FileTree.DirectoryItem)) {
        throw new Error('expected a directory item');
      }
      expect(root.getChild('config.json')).toSucceedWith(undefined);
      expect(tree.getChildItem('/app', 'config.json')).toSucceedWith(undefined);
      expect(tree.getChildItem('/', 'app')).toFailWith(/\/: not found/);
      expect(tree.getChildItem('/', 'x')).toFailWith(/\/: not found/);
    });

    test('has every directory of a nested prefix, but only the prefix is in the tree', async () => {
      server.files.clear();
      const tree = await server.open({ prefix: '/a/b' });
      expect(tree.getChildren('/a/b')).toSucceedWith([]);
      expect(tree.getItem('/a')).toFailWith(/\/a: not found/);
      expect(tree.getChildItem('/a', 'b')).toFailWith(/\/a: not found/);
    });

    test('keeps the prefix directory when its last file is deleted', async () => {
      server.files.clear();
      server.put('/only.json', 'x');
      const tree = await server.open({ prefix: '/app' });
      tree.deleteFile('only.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(tree.getChildren('/app')).toSucceedWith([]);
      expect(tree.deleteDirectory('/app')).toFailWith(/\/app: the root of this tree cannot be deleted/);
      expect(tree.deleteDirectory('/other')).toFailWith(/\/other: not found/);
      expect(tree.getItem('/app')).toSucceed();
    });

    test('creates directories only under the prefix', async () => {
      const tree = await server.open({ prefix: '/app' });
      expect(tree.createDirectory('/outside')).toFailWith(/\/outside: not under \/app/);
      expect(tree.getItem('/outside')).toFail();
      expect(tree.createDirectory('sub')).toSucceedWith('/app/sub');
      expect(tree.deleteDirectory('sub')).toSucceedWith(true);
      const root = FileTree.FileTree.create(tree).orThrow().getDirectory('/app').orThrow();
      if (!FileTree.isMutableDirectoryItem(root)) {
        throw new Error('expected a mutable directory');
      }
      expect(root.createChildDirectory('child')).toSucceed();
      expect(tree.getItem('/app/child')).toSucceed();
    });

    test("treats '/' as no prefix", async () => {
      const tree = await server.open({ prefix: '/' });
      expect(tree.getItem('/')).toSucceed();
      expect(tree.getFileContents('/a.json')).toSucceedWith('a');
      expect(tree.createDirectory('/d')).toSucceedWith('/d');
    });

    test('says a file outside the prefix is not mutable', async () => {
      const tree = await server.open({ prefix: '/app' });
      expect(tree.fileIsMutable('/a.json')).toFailWithDetail(/not under \/app/, 'path-excluded');
      expect(tree.fileIsMutable('a.json')).toSucceedWithDetail(true, 'persistent');
      expect(tree.writeFileAtomically('/a.json', 'x', { guarantee: 'session' })).toFail();
    });

    test('normalizes the prefix', async () => {
      const tree = await server.open({ prefix: '//app//data/' });
      expect(tree.getFileContents('/app/data/a.json')).toSucceedWith('a');
      tree.saveFileContents('a.json', 'a1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1']);
    });

    test.each(['/app/../x', '/./app'])('refuses a prefix with a relative segment: %s', async (prefix) => {
      expect(
        await HttpTreeAccessors.fromHttp({ baseUrl: 'http://localhost', fetchImpl: server.fetchImpl, prefix })
      ).toFailWith(/must not contain/);
    });

    test('must be an absolute path', async () => {
      expect(
        await HttpTreeAccessors.fromHttp({
          baseUrl: 'http://localhost',
          fetchImpl: server.fetchImpl,
          prefix: 'app'
        })
      ).toFailWith(/app: prefix must be an absolute path/);
    });
  });

  describe('a file that cannot be synchronized', () => {
    /**
     * Runs a sync that fails on `held` and saves `/c.json`, then one that retries `held`,
     * checking the requests each sends.
     */
    async function expectOthersSynced(
      tree: HttpTreeAccessors,
      failure: RegExp,
      held: string,
      requests: { first: string[]; retry: string[] }
    ): Promise<void> {
      server.requests.splice(0);
      expect(await tree.syncToDisk()).toFailWith(failure);
      expect(server.requests).toEqual(requests.first);
      expect(server.contentsOf('/c.json')).toBe('c');
      expect(tree.getDirtyPaths()).toEqual([held]);

      server.stopIntercepting();
      server.requests.splice(0);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.requests).toEqual(requests.retry);
      expect(tree.isDirty()).toBe(false);
    }

    test('is held for the next sync while the others are saved, when the server refuses it', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/c.json', 'c').orThrow();
      server.intercept = (method, path) =>
        method === 'PUT' && path === '/a.json'
          ? jsonResponse({ error: 'too large' }, { status: 422 })
          : undefined;
      await expectOthersSynced(tree, /sync \/a\.json: HTTP 422/, '/a.json', {
        first: ['PUT /a.json', 'PUT /c.json', 'POST /sync'],
        retry: ['PUT /a.json', 'POST /sync']
      });
      expect(server.contentsOf('/a.json')).toBe('a1');
    });

    test('does not keep a change made while the sync ends waiting behind a failure, with autoSync', async () => {
      const tree = await server.open({ autoSync: true });
      let edited = false;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json') {
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        if (path === '/sync' && !edited) {
          edited = true;
          tree.saveFileContents('/c.json', 'c').orThrow();
        }
        return undefined;
      };
      server.requests.splice(0);
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.contentsOf('/b.json')).toBe('b1');
      expect(server.contentsOf('/c.json')).toBe('c');
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(server.requests).toEqual([
        'PUT /a.json',
        'PUT /b.json',
        'POST /sync',
        'PUT /c.json',
        'POST /sync'
      ]);
    });

    test('does not keep a change made while the sync ends waiting behind a failure', async () => {
      const tree = await server.open();
      let second: Promise<unknown> | undefined;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json') {
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        if (path === '/sync' && second === undefined) {
          tree.saveFileContents('/c.json', 'c').orThrow();
          second = tree.syncToDisk();
        }
        return undefined;
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/^sync \/a\.json: HTTP 422/);
      expect(await second).toFailWith(/^sync \/a\.json: HTTP 422/);
      expect(server.contentsOf('/c.json')).toBe('c');
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(server.requests.filter((r) => r === 'PUT /a.json')).toEqual(['PUT /a.json']);
    });

    /** Refuses the first `refusals` saves of `/a.json`, and runs `atSync` at the first end of a sync. */
    function refuseA(refusals: number, atSync: () => void): void {
      let refused = 0;
      let ended = false;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json' && refused < refusals) {
          refused++;
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        if (path === '/sync' && !ended) {
          ended = true;
          atSync();
        }
        return undefined;
      };
    }

    test('is sent once more when changed after failing, with autoSync', async () => {
      const tree = await server.open({ autoSync: true });
      refuseA(1, () => tree.saveFileContents('/a.json', 'a2').orThrow());
      server.requests.splice(0);
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.contentsOf('/a.json')).toBe('a2');
      expect(tree.isDirty()).toBe(false);
      expect(server.requests).toEqual([
        'PUT /a.json',
        'PUT /b.json',
        'POST /sync',
        'PUT /a.json',
        'POST /sync'
      ]);
    });

    test('is sent once more when changed after failing, by a call waiting on the sync', async () => {
      const tree = await server.open();
      let second: Promise<Result<void>> | undefined;
      refuseA(1, () => {
        tree.saveFileContents('/a.json', 'a2').orThrow();
        second = tree.syncToDisk();
      });
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/^sync \/a\.json: HTTP 422/);
      expect(await second).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a2');
      expect(tree.isDirty()).toBe(false);
    });

    test('is sent only once more when it keeps failing after a change', async () => {
      const tree = await server.open({ autoSync: true });
      refuseA(Number.POSITIVE_INFINITY, () => tree.saveFileContents('/a.json', 'a2').orThrow());
      server.requests.splice(0);
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.requests.filter((r) => r === 'PUT /a.json')).toEqual(['PUT /a.json', 'PUT /a.json']);
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
    });

    test('is not dirty once it is deleted after its save failed', async () => {
      const tree = await server.open();
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json') {
          tree.deleteFile('/a.json').orThrow();
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        return undefined;
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.files.has('/a.json')).toBe(false);
      expect(tree.isDirty()).toBe(false);
    });

    test('reports every failed end of a sync, even after a failure stops mattering', async () => {
      const tree = await server.open();
      let ends = 0;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/x.json') {
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        if (method === 'POST' && path === '/sync') {
          ends++;
          if (ends === 1) {
            tree.deleteFile('/x.json').orThrow();
            tree.saveFileContents('/c.json', 'c2').orThrow();
          }
          return textResponse(`end ${ends} refused`, { status: 400 });
        }
        return undefined;
      };
      tree.saveFileContents('/x.json', 'x1').orThrow();
      tree.saveFileContents('/c.json', 'c1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/^[^;]*end 1 refused[^;]*; [^;]*end 2 refused[^;]*$/);
      expect(ends).toBe(2);
      expect(server.contentsOf('/c.json')).toBe('c2');
    });

    test('still reports the failure of another file once a refused file is deleted', async () => {
      const tree = await server.open();
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json') {
          tree.deleteFile('/a.json').orThrow();
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        return method === 'PUT' && path === '/b.json'
          ? jsonResponse({ error: 'too large' }, { status: 422 })
          : undefined;
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/^sync \/b\.json: HTTP 422[^;]*$/);
      expect(tree.getDirtyPaths()).toEqual(['/b.json']);
    });

    test('is sent once more when changed while its refused save is in flight, with autoSync', async () => {
      const tree = await server.open({ autoSync: true });
      let refused = false;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json' && !refused) {
          refused = true;
          tree.saveFileContents('/a.json', 'a2').orThrow();
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        return undefined;
      };
      server.requests.splice(0);
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.contentsOf('/a.json')).toBe('a2');
      expect(tree.isDirty()).toBe(false);
      expect(server.requests).toEqual([
        'PUT /a.json',
        'PUT /b.json',
        'POST /sync',
        'PUT /a.json',
        'POST /sync'
      ]);
    });

    test('is not sent again in the same sync when it is edited after being refused', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/c.json', 'c').orThrow();
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json') {
          tree.saveFileContents('/a.json', 'a2').orThrow();
          return jsonResponse({ error: 'too large' }, { status: 422 });
        }
        return undefined;
      };
      await expectOthersSynced(tree, /sync \/a\.json: HTTP 422/, '/a.json', {
        first: ['PUT /a.json', 'PUT /c.json', 'POST /sync'],
        retry: ['PUT /a.json', 'POST /sync']
      });
      expect(server.contentsOf('/a.json')).toBe('a2');
    });

    test('is held for the next sync while the others are saved, when an earlier save cannot be checked', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      server.intercept = (method) =>
        method === 'PUT' ? textResponse('expired', { status: 401 }) : undefined;
      expect(await tree.syncToDisk()).toFail();

      tree.saveFileContents('/c.json', 'c').orThrow();
      server.requests.splice(0);
      server.intercept = (method, path) =>
        method === 'GET' && path === '/a.json' ? textResponse('expired', { status: 401 }) : undefined;
      await expectOthersSynced(tree, /sync \/a\.json: could not check an earlier save: HTTP 401/, '/a.json', {
        first: ['GET /a.json', 'PUT /c.json', 'POST /sync'],
        retry: ['GET /a.json', 'PUT /a.json', 'POST /sync']
      });
      expect(server.contentsOf('/a.json')).toBe('a1');
    });

    test('is held for the next sync while the others are saved, when its deletion fails', async () => {
      const tree = await server.open();
      tree.deleteFile('/a.json').orThrow();
      tree.saveFileContents('/c.json', 'c').orThrow();
      server.intercept = (method, path) =>
        method === 'DELETE' && path === '/a.json' ? textResponse('expired', { status: 401 }) : undefined;
      await expectOthersSynced(tree, /delete \/a\.json: HTTP 401/, '/a.json', {
        first: ['DELETE /a.json', 'PUT /c.json', 'POST /sync'],
        retry: ['DELETE /a.json', 'POST /sync']
      });
      expect(server.files.has('/a.json')).toBe(false);
    });

    test('reports every file that failed, and a failed end of sync', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      tree.saveFileContents('/c.json', 'c1').orThrow();
      server.intercept = (method, path) =>
        (method === 'PUT' && path !== '/b.json') || path === '/sync'
          ? textResponse('denied', { status: 403 })
          : undefined;
      expect(await tree.syncToDisk()).toFailWith(
        /^sync \/a\.json: HTTP 403: denied; sync \/c\.json: HTTP 403: denied; HTTP 403: denied$/
      );
      expect(server.contentsOf('/b.json')).toBe('b1');
      expect(tree.getDirtyPaths()).toEqual(['/a.json', '/c.json']);
    });

    async function expectDeletionThenSave(tree: HttpTreeAccessors): Promise<void> {
      expect(await tree.syncToDisk()).toFailWith(/^delete \/a\.json: HTTP 401: expired$/);
      expect(server.requests.filter((r) => r.endsWith('/a.json'))).toEqual(['DELETE /a.json']);
      expect(server.contentsOf('/a.json')).toBe('a');
      expect(tree.getDirtyPaths()).toContain('/a.json');

      server.stopIntercepting();
      server.requests.splice(0);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.requests.filter((r) => r.endsWith('/a.json'))).toEqual(['DELETE /a.json', 'PUT /a.json']);
      expect(server.contentsOf('/a.json')).toBe('again');
      expect(tree.isDirty()).toBe(false);

      server.requests.splice(0);
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.requests).toEqual([]);
      expect(server.contentsOf('/a.json')).toBe('again');
    }

    test('holds a re-created file whose deletion failed, so that the deletion is sent first', async () => {
      const tree = await server.open();
      server.requests.splice(0);
      tree.deleteFile('/a.json').orThrow();
      tree.saveFileContents('/a.json', 'again').orThrow();
      server.intercept = (method) =>
        method === 'DELETE' ? textResponse('expired', { status: 401 }) : undefined;
      await expectDeletionThenSave(tree);
    });

    test('holds a file re-created while its failed deletion was being sent', async () => {
      const tree = await server.open();
      server.requests.splice(0);
      tree.deleteFile('/a.json').orThrow();
      server.intercept = (method) => {
        if (method !== 'DELETE') {
          return undefined;
        }
        tree.saveFileContents('/a.json', 'again').orThrow();
        tree.deleteFile('/a.json').orThrow();
        tree.saveFileContents('/a.json', 'again').orThrow();
        return textResponse('expired', { status: 401 });
      };
      await expectDeletionThenSave(tree);
    });

    test('does not end a sync that changed nothing on the server', async () => {
      const tree = await server.open();
      tree.saveFileContents('/new.json', 'x').orThrow();
      tree.deleteFile('/new.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
      expect(tree.isDirty()).toBe(false);
    });

    test('does not end a sync in which nothing reached the server', async () => {
      const tree = await server.open();
      tree.saveFileContents('/a.json', 'a1').orThrow();
      server.intercept = (method) => (method === 'PUT' ? textResponse('denied', { status: 403 }) : undefined);
      expect(await tree.syncToDisk()).toFailWith(/^sync \/a\.json: HTTP 403: denied$/);
      expect(server.requests.filter((r) => r === 'POST /sync')).toEqual([]);
    });
  });

  describe('a change made while an earlier save is being checked', () => {
    let tree: HttpTreeAccessors;

    /** Fails the next save, then runs a change while the next check of it is in flight. */
    function changeDuringCheck(change: () => void): void {
      server.intercept = (method) => {
        if (method !== 'PUT') {
          return undefined;
        }
        server.intercept = (checkMethod) => {
          if (checkMethod === 'GET') {
            server.stopIntercepting();
            change();
          }
          return undefined;
        };
        return textResponse('session expired', { status: 401 });
      };
    }

    beforeEach(async () => {
      tree = await server.open();
    });

    test('a deletion is not overtaken by the contents read before it', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      changeDuringCheck(() => tree.deleteFile('/a.json').orThrow());
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.saveFileContents('/a.json', 'stale').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.stored).not.toContain('stale');
      expect(server.files.has('/a.json')).toBe(false);
      expect(server.writes).toEqual(['DELETE /a.json v1']);
    });

    test('an edit is sent instead of the contents read before it', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      changeDuringCheck(() => tree.saveFileContents('/a.json', 'newest').orThrow());
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.saveFileContents('/a.json', 'stale').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.stored).not.toContain('stale');
      expect(server.contentsOf('/a.json')).toBe('newest');
    });
  });

  describe('reading versions from responses', () => {
    test('fails to load from a server whose listing reports versions in the wrong shape', async () => {
      server.intercept = (method, path) =>
        path === '/' ? jsonResponse({ path: '/', children: [], versioned: 'yes' }) : undefined;
      expect(
        await HttpTreeAccessors.fromHttp({ baseUrl: 'http://localhost', fetchImpl: server.fetchImpl })
      ).toFailWith(/invalid response.*versioned/i);
    });

    test('does not trust a save whose response has a version in the wrong shape', async () => {
      const tree = await server.open();
      let answered = false;
      server.intercept = (method, path) => {
        if (method !== 'PUT' || answered) {
          return undefined;
        }
        answered = true;
        server.put(path, 'a1');
        return jsonResponse({ path, contents: 'a1', version: 7 });
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/invalid response.*version/i);
      tree.saveFileContents('/a.json', 'a2').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a2');
      expect(tree.getConflicts()).toEqual([]);
    });
  });

  describe('conflicts', () => {
    test('a stale client does not overwrite a newer save', async () => {
      const [first, second] = [await server.open(), await server.open()];
      first.saveFileContents('/a.json', 'first').orThrow();
      expect(await first.syncToDisk()).toSucceed();

      second.saveFileContents('/a.json', 'second').orThrow();
      expect(await second.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/i);
      expect(server.contentsOf('/a.json')).toBe('first');
      expect(second.getFileContents('/a.json')).toSucceedWith('second');
      expect(second.getConflicts()).toEqual([{ path: '/a.json', currentVersion: 'v3' }]);
      expect(second.isDirty()).toBe(true);
      expect(second.getDirtyPaths()).toEqual(['/a.json']);
    });

    test('a stale client does not delete a newer save', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.deleteFile('/a.json').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json/);
      expect(server.contentsOf('/a.json')).toBe('newer');
      expect(tree.getConflicts()).toEqual([{ path: '/a.json', currentVersion: 'v3' }]);
    });

    test('reports a file that was deleted on the server', async () => {
      const tree = await server.open();
      server.files.delete('/a.json');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFail();
      expect(tree.getConflicts()).toEqual([{ path: '/a.json', currentVersion: null }]);
    });

    test('one conflict does not stop other files from saving, now or later', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json$/);
      expect(server.contentsOf('/b.json')).toBe('b1');

      tree.saveFileContents('/b.json', 'b2').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/b.json')).toBe('b2');
      expect(server.contentsOf('/a.json')).toBe('newer');
    });

    test.each<[string, (tree: HttpTreeAccessors) => void]>([
      ['saved', (tree) => tree.saveFileContents('/a.json', 'more').orThrow()],
      ['deleted', (tree) => tree.deleteFile('/a.json').orThrow()]
    ])('reports again, without a request, when a file in conflict is %s', async (__name, change) => {
      const onConflict = jest.fn();
      const tree = await server.open({ onConflict });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFail();
      expect(await tree.syncToDisk()).toSucceed();

      change(tree);
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json/);
      expect(onConflict.mock.calls).toEqual([
        [{ path: '/a.json', currentVersion: 'v3' }],
        [{ path: '/a.json', currentVersion: 'v3' }]
      ]);
      expect(server.writes).toHaveLength(1);
    });

    test('stays in conflict when another file then fails for a different reason', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      server.intercept = (method, path) =>
        method !== 'GET' && path === '/b.json' ? textResponse('no', { status: 400 }) : undefined;
      tree.saveFileContents('/a.json', 'mine').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/b\.json.*400.*changed on the server.*\/a\.json/);
      server.stopIntercepting();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/b.json')).toBe('b1');
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
    });

    test('a deletion in conflict is not retried after a different failure', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      server.intercept = (method, path) =>
        method === 'DELETE' && path === '/b.json' ? textResponse('no', { status: 400 }) : undefined;
      tree.deleteFile('/a.json').orThrow();
      tree.deleteFile('/b.json').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/b\.json.*400/);
      server.stopIntercepting();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['DELETE /a.json v1', 'DELETE /b.json v2']);
    });

    test('treats a 409 that is not a version conflict as an ordinary failure', async () => {
      const tree = await server.open();
      server.intercept = (method) =>
        method === 'PUT' ? textResponse('something else', { status: 409 }) : undefined;
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/409.*something else/i);
      expect(tree.getConflicts()).toEqual([]);
    });

    test('logs and carries on when onConflict throws', async () => {
      const logger = new Logging.InMemoryLogger('all');
      const tree = await server.open({
        logger: new Logging.LogReporter<unknown>({ logger }),
        onConflict: () => {
          throw new Error('listener broke');
        }
      });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json$/);
      expect(server.contentsOf('/b.json')).toBe('b1');
      expect(logger.logged.join('\n')).toMatch(/listener broke/);
    });
  });

  describe('overwriteConflict()', () => {
    test('replaces the newer server copy with the local one', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFail();
      expect(await tree.overwriteConflict('a.json')).toSucceedWith('/a.json');
      expect(server.contentsOf('/a.json')).toBe('mine');
      expect(tree.getConflicts()).toEqual([]);
      expect(tree.isDirty()).toBe(false);
    });

    test('recreates a file that was deleted on the server', async () => {
      const tree = await server.open();
      server.files.delete('/a.json');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFail();
      expect(await tree.overwriteConflict('/a.json')).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('mine');
    });

    test('repeats a local deletion', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.deleteFile('/a.json').orThrow();
      expect(await tree.syncToDisk()).toFail();
      expect(await tree.overwriteConflict('/a.json')).toSucceed();
      expect(server.files.has('/a.json')).toBe(false);
    });

    test('is a new conflict if the file has changed again', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFail();
      server.put('/a.json', 'newest');
      expect(await tree.overwriteConflict('/a.json')).toFailWith(/changed on the server/i);
      expect(server.contentsOf('/a.json')).toBe('newest');
      expect(tree.getConflicts()).toEqual([{ path: '/a.json', currentVersion: 'v4' }]);
    });

    test('succeeds when called from onConflict, and the sync that found the conflict succeeds too', async () => {
      const overwrites: Promise<unknown>[] = [];
      const tree: HttpTreeAccessors = await server.open({
        onConflict: ({ path }) => {
          overwrites.push(tree.overwriteConflict(path).then((result) => expect(result).toSucceedWith(path)));
        }
      });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      await Promise.all(overwrites);
      expect(overwrites).toHaveLength(1);
      expect(server.contentsOf('/a.json')).toBe('mine');
      expect(tree.isDirty()).toBe(false);
    });

    test('saves the file when a sync that found its conflict is still finishing', async () => {
      const tree = await server.open();
      let overwrite: Promise<unknown> | undefined;
      server.intercept = (method, path) => {
        if (path === '/sync' && overwrite === undefined) {
          overwrite = tree
            .overwriteConflict('/a.json')
            .then((result) => expect(result).toSucceedWith('/a.json'));
        }
        return undefined;
      };
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      // Another file is saved, so that the sync is still ending on the server.
      tree.saveFileContents('/c.json', 'c').orThrow();
      await tree.syncToDisk();
      await overwrite;
      expect(overwrite).toBeDefined();
      expect(server.contentsOf('/a.json')).toBe('mine');
      expect(tree.isDirty()).toBe(false);
    });

    test('is not affected by a conflict in another file, which is still reported', async () => {
      const tree = await server.open({ autoSync: true });
      server.put('/a.json', 'newer');
      server.put('/b.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      tree.saveFileContents('/b.json', 'mine').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tree.getConflicts()).toHaveLength(2);
      expect(await tree.overwriteConflict('/a.json')).toSucceedWith('/a.json');
      expect(server.contentsOf('/a.json')).toBe('mine');
      expect(await tree.syncToDisk()).toFailWith(/server: \/b\.json$/);
    });

    test('fails for a file that is not in conflict', async () => {
      const tree = await server.open();
      expect(await tree.overwriteConflict('/a.json')).toFailWith(/\/a\.json: not in conflict/);
    });
  });

  describe('reporting the outcome of a save', () => {
    test('is dirty while an automatic sync is in flight, so a caller sees its failure', async () => {
      const tree = await server.open({ autoSync: true });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(tree.isDirty()).toBe(true);
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json/);
    });

    test('every caller that waits on the same sync sees the conflict', async () => {
      const tree = await server.open();
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      const results = await Promise.all([tree.syncToDisk(), tree.syncToDisk()]);
      expect(results[0]).toFailWith(/\/a\.json/);
      expect(results[1]).toFailWith(/\/a\.json/);
    });

    test('reports once a conflict that an automatic sync already finished finding', async () => {
      let onFound: () => void = () => undefined;
      const found = new Promise<void>((resolve) => {
        onFound = resolve;
      });
      const tree = await server.open({ autoSync: true, onConflict: () => onFound() });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      await found;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await tree.syncToDisk()).toFailWith(/\/a\.json/);
      expect(await tree.syncToDisk()).toSucceed();
    });

    test('saves a change that arrives after a running sync has drained the queue', async () => {
      const tree = await server.open();
      let late: Promise<unknown> | undefined;
      server.intercept = (method, path) => {
        if (path === '/sync' && late === undefined) {
          tree.saveFileContents('/b.json', 'late').orThrow();
          late = tree.syncToDisk().then((result) => {
            expect(result).toSucceed();
            expect(server.contentsOf('/b.json')).toBe('late');
          });
        }
        return undefined;
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      await late;
      expect(late).toBeDefined();
      expect(tree.isDirty()).toBe(false);
    });

    test('saves a change that arrives while a sync that found a conflict is finishing', async () => {
      const tree = await server.open({ autoSync: true });
      let sent = false;
      server.intercept = (method, path) => {
        if (path === '/sync' && !sent) {
          sent = true;
          tree.saveFileContents('/b.json', 'late').orThrow();
        }
        return undefined;
      };
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      // Another file is saved, so that the sync is still ending on the server.
      tree.saveFileContents('/c.json', 'c').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.contentsOf('/b.json')).toBe('late');
      expect(tree.getDirtyPaths()).toEqual(['/a.json']);
    });

    test('callers that arrive together all see a conflict an automatic sync found', async () => {
      const tree = await server.open({ autoSync: true });
      server.put('/a.json', 'newer');
      tree.saveFileContents('/a.json', 'mine').orThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const results = await Promise.all([tree.syncToDisk(), tree.syncToDisk()]);
      expect(results[0]).toFailWith(/\/a\.json/);
      expect(results[1]).toFailWith(/\/a\.json/);
    });

    test('a file deleted while a sync is sending does not block later syncs', async () => {
      const tree = await server.open();
      let deleted = false;
      server.intercept = (method, path) => {
        if (method === 'PUT' && path === '/a.json' && !deleted) {
          deleted = true;
          tree.deleteFile('/b.json').orThrow();
        }
        return undefined;
      };
      tree.saveFileContents('/a.json', 'a1').orThrow();
      tree.saveFileContents('/b.json', 'b1').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1', 'DELETE /b.json v2']);
      expect(tree.isDirty()).toBe(false);
    });

    test('does not retry because a response body happens to contain a retryable status', async () => {
      const tree = await server.open();
      let attempts = 0;
      server.intercept = (method) => {
        if (method !== 'PUT') {
          return undefined;
        }
        attempts++;
        return textResponse('row 503 is invalid', { status: 400 });
      };
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/row 503/);
      expect(attempts).toBe(1);
    });

    test('does not retry when the server requires a version', async () => {
      const tree = await server.open();
      let attempts = 0;
      server.intercept = (method) => {
        if (method !== 'PUT') {
          return undefined;
        }
        attempts++;
        return textResponse('network policy: version required', { status: 428 });
      };
      tree.saveFileContents('/a.json', 'mine').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/428/);
      expect(attempts).toBe(1);
    });
  });

  describe('when a save failed and the server did not store it', () => {
    let tree: HttpTreeAccessors;

    /** Fails the next save of a file before it reaches the server. */
    function failBeforeServer(path: string, status: number): void {
      server.intercept = (method, requestPath) => {
        if (method !== 'PUT' || requestPath !== path) {
          return undefined;
        }
        server.stopIntercepting();
        return textResponse('session expired', { status });
      };
    }

    beforeEach(async () => {
      tree = await server.open();
    });

    test('reverting the file never puts the abandoned contents on the server', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.saveFileContents('/a.json', 'a').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a');
      expect(server.stored).not.toContain('abandoned');
      expect(tree.isDirty()).toBe(false);
    });

    test('deleting the file never puts the abandoned contents on the server', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.deleteFile('/a.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.files.has('/a.json')).toBe(false);
      expect(server.stored).not.toContain('abandoned');
      expect(server.writes).toEqual(['DELETE /a.json v1']);
    });

    test('a new file that was never created is not created by a later delete', async () => {
      tree.saveFileContents('/new.json', 'abandoned').orThrow();
      failBeforeServer('/new.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.deleteFile('/new.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.files.has('/new.json')).toBe(false);
      expect(server.stored).not.toContain('abandoned');
      expect(server.writes).toEqual([]);
    });

    test('saving again sends only the newest contents', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      tree.saveFileContents('/a.json', 'a2').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.writes).toEqual(['PUT /a.json v1']);
      expect(server.stored).not.toContain('abandoned');
    });

    test('checks the earlier save in the same namespace, retrying a transient failure', async () => {
      const urls: string[] = [];
      const namespaced = await server.open({
        namespace: 'ns',
        fetchImpl: async (input, init) => {
          urls.push(`${init?.method ?? 'GET'} ${input.toString()}`);
          return server.fetchImpl(input, init);
        }
      });
      namespaced.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await namespaced.syncToDisk()).toFailWith(/401/);
      let unavailable = 1;
      server.intercept = (method) =>
        method === 'GET' && unavailable-- > 0 ? textResponse('busy', { status: 503 }) : undefined;
      namespaced.saveFileContents('/a.json', 'a').orThrow();
      urls.length = 0;
      expect(await namespaced.syncToDisk()).toSucceed();
      const checks = urls.filter((url) => url.startsWith('GET ') && url.includes('/file?'));
      expect(checks).toHaveLength(2);
      expect(checks[0]).toMatch(/path=%2Fa\.json&namespace=ns$/);
      expect(server.stored).not.toContain('abandoned');
    });

    test('a change someone else made in the meantime is a conflict, and is kept', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      server.put('/a.json', 'theirs');
      tree.saveFileContents('/a.json', 'a').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/);
      expect(tree.getConflicts()).toEqual([{ path: '/a.json', currentVersion: 'v3' }]);
      expect(server.contentsOf('/a.json')).toBe('theirs');
      expect(server.writes).toEqual([]);
    });

    test('a deletion someone else made in the meantime is a conflict', async () => {
      tree.saveFileContents('/a.json', 'abandoned').orThrow();
      failBeforeServer('/a.json', 401);
      expect(await tree.syncToDisk()).toFailWith(/401/);
      server.files.delete('/a.json');
      tree.deleteFile('/a.json').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/);
      expect(tree.getConflicts()).toEqual([{ path: '/a.json', currentVersion: null }]);
    });
  });

  describe('when the server stored a save but the tree was told that it failed', () => {
    let tree: HttpTreeAccessors;

    /** Lets the server store the next save of a file, then answers with a failure. */
    function loseResponse(path: string): void {
      server.intercept = (method, requestPath) => {
        if (method !== 'PUT' || requestPath !== path) {
          return undefined;
        }
        server.stopIntercepting();
        server.put(path, tree.getFileContents(path).orThrow());
        return textResponse('gateway gave up', { status: 504 });
      };
    }

    beforeEach(async () => {
      tree = await server.open();
    });

    test('a later delete removes the file', async () => {
      tree.saveFileContents('/new.json', 'n').orThrow();
      loseResponse('/new.json');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      expect(server.files.has('/new.json')).toBe(true);
      tree.deleteFile('/new.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.files.has('/new.json')).toBe(false);
    });

    test('a later save is not a conflict with the earlier one', async () => {
      tree.saveFileContents('/a.json', 'a1').orThrow();
      loseResponse('/a.json');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      tree.saveFileContents('/a.json', 'a2').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a2');
    });

    test.each<[string, () => void]>([
      ['save', () => tree.saveFileContents('/a.json', 'a2').orThrow()],
      ['delete', () => tree.deleteFile('/a.json').orThrow()]
    ])("a later %s does not overwrite someone else's change", async (__name, change) => {
      tree.saveFileContents('/a.json', 'a1').orThrow();
      loseResponse('/a.json');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      server.put('/a.json', 'theirs');
      change();
      expect(await tree.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/);
      expect(server.contentsOf('/a.json')).toBe('theirs');
    });

    test('a later save is not a conflict after a second failure', async () => {
      tree.saveFileContents('/a.json', 'a1').orThrow();
      loseResponse('/a.json');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      tree.saveFileContents('/a.json', 'a2').orThrow();
      server.intercept = (method) =>
        method === 'PUT' ? textResponse('still down', { status: 504 }) : undefined;
      expect(await tree.syncToDisk()).toFailWith(/sync \/a\.json.*504/);
      server.stopIntercepting();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a2');
    });

    test('a later save goes ahead without a check when the server refused the earlier contents', async () => {
      server.intercept = (method) =>
        method === 'PUT' ? textResponse('bad contents', { status: 400 }) : undefined;
      tree.saveFileContents('/a.json', 'bad').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/400/);
      server.stopIntercepting();
      server.requests.length = 0;
      tree.saveFileContents('/a.json', 'good').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('good');
      expect(server.requests).toEqual(['PUT /a.json', 'POST /sync']);
    });

    test.each<[number, RegExp]>([
      [504, /delete \/new\.json.*504/],
      [401, /delete \/new\.json.*401/]
    ])(
      'a later delete is kept while the check of the earlier save fails with %d',
      async (status, expected) => {
        tree.saveFileContents('/new.json', 'n').orThrow();
        loseResponse('/new.json');
        expect(await tree.syncToDisk()).toFailWith(/504/);
        tree.deleteFile('/new.json').orThrow();
        server.intercept = (method) => (method === 'GET' ? textResponse('not now', { status }) : undefined);
        expect(await tree.syncToDisk()).toFailWith(expected);
        expect(tree.getDirtyPaths()).toEqual(['/new.json']);
        expect(server.writes).toEqual([]);
        server.stopIntercepting();
        expect(await tree.syncToDisk()).toSucceed();
        expect(server.files.has('/new.json')).toBe(false);
      }
    );

    test('a later save is not sent while the check of the earlier save fails', async () => {
      tree.saveFileContents('/a.json', 'a1').orThrow();
      loseResponse('/a.json');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      tree.saveFileContents('/a.json', 'a2').orThrow();
      server.intercept = (method) => (method === 'GET' ? textResponse('down', { status: 500 }) : undefined);
      expect(await tree.syncToDisk()).toFailWith(/sync \/a\.json: could not check an earlier save.*500/);
      expect(server.writes).toEqual([]);
      server.stopIntercepting();
      expect(await tree.syncToDisk()).toSucceed();
      expect(server.contentsOf('/a.json')).toBe('a2');
    });

    test('a file that the server refused to create can be deleted', async () => {
      server.intercept = (method) =>
        method === 'PUT' ? textResponse('bad contents', { status: 400 }) : undefined;
      tree.saveFileContents('/new.json', 'n').orThrow();
      expect(await tree.syncToDisk()).toFailWith(/400/);
      tree.deleteFile('/new.json').orThrow();
      expect(await tree.syncToDisk()).toSucceed();
      expect(tree.isDirty()).toBe(false);
    });
  });
});
