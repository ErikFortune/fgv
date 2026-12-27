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
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { fail, type Result, succeed } from '@fgv/ts-utils';
import type { Hono } from 'hono';

import {
  createStorageRoutes,
  FsStorageProvider,
  FsStorageProviderFactory,
  type IHttpStorageProvider,
  isConditionalStorageProvider
} from '../../../packlets/storage';

const conflict: unknown = expect.objectContaining({ code: 'version-conflict' });

describe('conditional writes', () => {
  let rootPath: string;
  let provider: FsStorageProvider;

  beforeEach(() => {
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-http-storage-conditional-'));
    provider = new FsStorageProvider(rootPath);
  });

  afterEach(() => {
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  async function save(itemPath: string, contents: string): Promise<string> {
    return (await provider.saveFile(itemPath, contents)).orThrow().version!;
  }

  describe('FsStorageProvider', () => {
    test('reports one version for the same contents, however they are read', async () => {
      const version = await save('/a.txt', 'one');
      expect(await provider.getFile('/a.txt')).toSucceedAndSatisfy((file) => {
        expect(file.version).toBe(version);
      });
      expect(await provider.getFile('/a.txt', 'base64')).toSucceedAndSatisfy((file) => {
        expect(file.version).toBe(version);
      });
      expect(await save('/a.txt', 'two')).not.toBe(version);
    });

    test('saves over the expected version and returns the new one', async () => {
      const version = await save('/a.txt', 'one');
      expect(await provider.saveFileIfVersion('/a.txt', 'two', version, 'text/plain')).toSucceedAndSatisfy(
        (saved) => {
          expect(saved).toMatchObject({ path: '/a.txt', contents: 'two', contentType: 'text/plain' });
          expect(saved.version).not.toBe(version);
        }
      );
      expect(fs.readFileSync(path.join(rootPath, 'a.txt'), 'utf8')).toBe('two');
    });

    test('refuses to save over a newer version', async () => {
      const stale = await save('/a.txt', 'one');
      const currentVersion = await save('/a.txt', 'two');
      expect(await provider.saveFileIfVersion('/a.txt', 'three', stale)).toFailWithDetail(
        /a\.txt: file has changed/,
        { code: 'version-conflict', currentVersion }
      );
      expect(fs.readFileSync(path.join(rootPath, 'a.txt'), 'utf8')).toBe('two');
    });

    test('refuses to recreate a file that was deleted', async () => {
      const version = await save('/a.txt', 'one');
      (await provider.deleteFile('/a.txt')).orThrow();
      expect(await provider.saveFileIfVersion('/a.txt', 'two', version)).toFailWithDetail(
        /a\.txt: file was deleted/,
        { code: 'version-conflict', currentVersion: null }
      );
      expect(fs.existsSync(path.join(rootPath, 'a.txt'))).toBe(false);
    });

    test('creates a file, with its directory, only if it does not exist', async () => {
      expect(await provider.saveFileIfVersion('/new/a.txt', 'one', null)).toSucceed();
      expect(await provider.saveFileIfVersion('/new/a.txt', 'two', null)).toFailWithDetail(
        /file has changed/,
        conflict
      );
    });

    test('accepts a repeat of a save that already succeeded', async () => {
      const version = await save('/a.txt', 'one');
      const first = (await provider.saveFileIfVersion('/a.txt', 'two', version)).orThrow();
      expect(await provider.saveFileIfVersion('/a.txt', 'two', version)).toSucceedAndSatisfy((repeat) => {
        expect(repeat.version).toBe(first.version);
      });
    });

    test('lets exactly one of several simultaneous saves win, across provider instances', async () => {
      const version = await save('/a.txt', 'start');
      const results = await Promise.all(
        ['one', 'two', 'three', 'four'].map((contents) =>
          new FsStorageProvider(rootPath).saveFileIfVersion('/a.txt', contents, version)
        )
      );
      const winners = results.filter((r) => r.isSuccess());
      expect(winners).toHaveLength(1);
      expect(fs.readFileSync(path.join(rootPath, 'a.txt'), 'utf8')).toBe(winners[0].orThrow().contents);
    });

    test('deletes only the expected version', async () => {
      const stale = await save('/a.txt', 'one');
      const currentVersion = await save('/a.txt', 'two');
      expect(await provider.deleteFileIfVersion('/a.txt', stale)).toFailWithDetail(/file has changed/, {
        code: 'version-conflict',
        currentVersion
      });
      expect(await provider.deleteFileIfVersion('/a.txt', currentVersion)).toSucceedWith(true);
      expect(await provider.deleteFileIfVersion('/a.txt', currentVersion)).toSucceedWith(false);
    });

    test('reports other failures without a conflict', async () => {
      (await provider.createDirectory('/dir')).orThrow();
      expect(await provider.saveFileIfVersion('/dir', 'x', null)).toFailWithDetail(
        /\/dir: is not a regular file/,
        undefined
      );
      expect(await provider.deleteFileIfVersion('/dir', 'x')).toFailWithDetail(
        /\/dir: is not a regular file/,
        undefined
      );
      expect(await provider.saveFile('/dir', 'x')).toFailWith(/\/dir: is not a regular file/);
      expect(await provider.getFile('/dir')).toFailWith(/not a file/);
      expect(await provider.deleteFile('/dir')).toFailWith(/not a file/);
    });
  });

  describe('writing a file', () => {
    test('replaces the file without leaving a temporary file behind', async () => {
      await save('/a.txt', 'one');
      await save('/a.txt', 'two');
      expect(fs.readFileSync(path.join(rootPath, 'a.txt'), 'utf8')).toBe('two');
      expect(fs.readdirSync(rootPath)).toEqual(['a.txt']);
    });

    test('removes the temporary file when the write fails', async () => {
      await save('/a.txt', 'one');
      const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('rename failed'));
      try {
        expect(await provider.saveFile('/a.txt', 'two')).toFailWith(/a\.txt: rename failed/);
      } finally {
        rename.mockRestore();
      }
      expect(fs.readdirSync(rootPath)).toEqual(['a.txt']);
      expect(fs.readFileSync(path.join(rootPath, 'a.txt'), 'utf8')).toBe('one');
    });

    test('refuses to replace a directory', async () => {
      (await provider.createDirectory('/dir')).orThrow();
      expect(await provider.saveFile('/dir', 'x')).toFailWith(/\/dir: is not a regular file/);
      expect(fs.readdirSync(rootPath)).toEqual(['dir']);
      expect(fs.statSync(path.join(rootPath, 'dir')).isDirectory()).toBe(true);
    });

    test('refuses to save or delete a name reserved for temporary files', async () => {
      const reserved = '/a.txt.1234.fgv-storage-tmp';
      fs.writeFileSync(path.join(rootPath, reserved), 'partial');
      expect(await provider.saveFile(reserved, 'x')).toFailWith(/reserved for temporary files/);
      expect(await provider.saveFileIfVersion(reserved, 'x', null)).toFailWithDetail(
        /reserved for temporary files/,
        undefined
      );
      expect(await provider.deleteFile(reserved)).toFailWith(/reserved for temporary files/);
      expect(await provider.deleteFileIfVersion(reserved, 'v')).toFailWithDetail(
        /reserved for temporary files/,
        undefined
      );
      expect(fs.readFileSync(path.join(rootPath, reserved), 'utf8')).toBe('partial');

      const app = createStorageRoutes({ providers: new FsStorageProviderFactory({ rootPath }) });
      const put = await app.request('/file', {
        method: 'PUT',
        body: JSON.stringify({ path: reserved, contents: 'x' })
      });
      expect(put.status).toBe(400);
      expect((await app.request(`/file?path=${reserved}`, { method: 'DELETE' })).status).toBe(404);
    });

    test.each([
      '/x.fgv-storage-tmp/',
      '/d.fgv-storage-tmp/f.json',
      '/a.json.1234.fgv-storage-tmp.',
      '/d.fgv-storage-tmp. /f.json',
      '/a.json.1234.fgv-storage-tmp::$DATA',
      '/a.json.1234.fgv-storage-tmp. :s',
      '/a.json.1234.FGV-Storage-Tmp',
      '/D.FGV-STORAGE-TMP/f.json'
    ])('refuses a reserved name anywhere in the path: %s', async (reserved) => {
      expect(await provider.saveFile(reserved, 'x')).toFailWith(/reserved for temporary files/);
      expect(await provider.saveFileIfVersion(reserved, 'x', null)).toFailWith(/reserved/);
      expect(await provider.createDirectory(reserved)).toFailWith(/reserved for temporary files/);
      expect(fs.readdirSync(rootPath)).toEqual([]);

      const app = createStorageRoutes({ providers: new FsStorageProviderFactory({ rootPath }) });
      const put = await app.request('/file', {
        method: 'PUT',
        body: JSON.stringify({ path: reserved, contents: 'x' })
      });
      expect(put.status).toBe(400);
    });

    const posixOnly = process.platform === 'win32' ? test.skip : test;

    posixOnly('keeps the permission bits of a file it replaces', async () => {
      await save('/secret.txt', 'one');
      fs.chmodSync(path.join(rootPath, 'secret.txt'), 0o600);
      await save('/secret.txt', 'two');
      expect(fs.statSync(path.join(rootPath, 'secret.txt')).mode % 0o1000).toBe(0o600);
      expect(fs.readFileSync(path.join(rootPath, 'secret.txt'), 'utf8')).toBe('two');
    });

    posixOnly('creates a new file with the default permission bits', async () => {
      fs.writeFileSync(path.join(rootPath, 'reference.txt'), '');
      await save('/new.txt', 'one');
      expect(fs.statSync(path.join(rootPath, 'new.txt')).mode % 0o1000).toBe(
        fs.statSync(path.join(rootPath, 'reference.txt')).mode % 0o1000
      );
    });

    test('saves a file whose name is as long as the filesystem allows', async () => {
      const name = `/${'n'.repeat(250)}.json`;
      await save(name, 'long');
      expect(await provider.getFile(name)).toSucceedAndSatisfy((file) => expect(file.contents).toBe('long'));
    });

    // Windows creates symbolic links only with a privilege that test runners rarely have.
    posixOnly('refuses to replace a symbolic link', async () => {
      const version = await save('/target.txt', 'target');
      fs.symlinkSync(path.join(rootPath, 'target.txt'), path.join(rootPath, 'link.txt'));
      expect(await provider.saveFile('/link.txt', 'x')).toFailWith(/link\.txt: is a symbolic link/);
      expect(await provider.saveFileIfVersion('/link.txt', 'x', version)).toFailWithDetail(
        /symbolic link/,
        undefined
      );
      expect(fs.lstatSync(path.join(rootPath, 'link.txt')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(rootPath, 'target.txt'), 'utf8')).toBe('target');

      const app = createStorageRoutes({ providers: new FsStorageProviderFactory({ rootPath }) });
      fs.mkdirSync(path.join(rootPath, 'default'));
      fs.symlinkSync(path.join(rootPath, 'target.txt'), path.join(rootPath, 'default', 'link.txt'));
      const put = await app.request('/file', {
        method: 'PUT',
        body: JSON.stringify({ path: '/link.txt', contents: 'x' })
      });
      expect(put.status).toBe(400);
      expect(fs.readFileSync(path.join(rootPath, 'target.txt'), 'utf8')).toBe('target');
    });

    posixOnly('refuses to replace a socket', async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(path.join(rootPath, 'socket'), resolve));
      try {
        expect(await provider.saveFile('/socket', 'x')).toFailWith(/\/socket: is not a regular file/);
        expect(fs.lstatSync(path.join(rootPath, 'socket')).isSocket()).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    posixOnly('does not open a target that is not a regular file before a conditional write', async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(path.join(rootPath, 'socket'), resolve));
      const readFile = jest.spyOn(fs.promises, 'readFile');
      try {
        expect(await provider.saveFileIfVersion('/socket', 'x', 'v')).toFailWithDetail(
          /\/socket: is not a regular file/,
          undefined
        );
        expect(await provider.deleteFileIfVersion('/socket', 'v')).toFailWithDetail(
          /\/socket: is not a regular file/,
          undefined
        );
        expect(readFile).not.toHaveBeenCalled();
      } finally {
        readFile.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    // Windows creates symbolic links only with a privilege that test runners rarely have.
    posixOnly('refuses a conditional delete of a symbolic link', async () => {
      const version = await save('/target.txt', 'target');
      fs.symlinkSync(path.join(rootPath, 'target.txt'), path.join(rootPath, 'link.txt'));
      expect(await provider.deleteFileIfVersion('/link.txt', version)).toFailWithDetail(
        /link\.txt: is a symbolic link/,
        undefined
      );
      expect(fs.lstatSync(path.join(rootPath, 'link.txt')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(rootPath, 'target.txt'), 'utf8')).toBe('target');
    });

    /** A group other than the process's own that this process may give a file, if any. */
    function otherGroup(): number | undefined {
      return process.getuid?.() === 0
        ? 4321
        : process.getgroups?.().find((group) => group !== process.getegid?.());
    }
    const withOtherGroup = process.platform !== 'win32' && otherGroup() !== undefined ? test : test.skip;

    type HandleMethods = Pick<fs.promises.FileHandle, 'chown' | 'stat'>;

    /** Spies on a method of every file handle. */
    async function spyOnHandle<TMethod extends keyof HandleMethods>(
      method: TMethod
    ): Promise<jest.SpyInstance> {
      const probe = await fs.promises.open(rootPath, 'r');
      const handlePrototype = Object.getPrototypeOf(probe) as HandleMethods;
      await probe.close();
      return jest.spyOn(handlePrototype, method);
    }

    /** Makes every new file report a group other than `gid`, and `chown` fail with `code`. */
    async function refuseGroup(
      gid: number,
      code: string
    ): Promise<{ chown: jest.SpyInstance; restore: () => void }> {
      const stat = (await spyOnHandle('stat')).mockResolvedValue({ gid: gid + 1 } as unknown as fs.Stats);
      const chown = (await spyOnHandle('chown')).mockRejectedValue(
        Object.assign(new Error(`${code}: fchown`), { code })
      );
      return {
        chown,
        restore: () => {
          stat.mockRestore();
          chown.mockRestore();
        }
      };
    }

    withOtherGroup('keeps the group of a file it replaces', async () => {
      const gid = otherGroup()!;
      await save('/shared.txt', 'one');
      fs.chownSync(path.join(rootPath, 'shared.txt'), -1, gid);
      await save('/shared.txt', 'two');
      expect(fs.statSync(path.join(rootPath, 'shared.txt')).gid).toBe(gid);
    });

    posixOnly('does not change the group of a file that already has it', async () => {
      await save('/shared.txt', 'one');
      const chown = await spyOnHandle('chown');
      try {
        await save('/shared.txt', 'two');
        expect(chown).not.toHaveBeenCalled();
      } finally {
        chown.mockRestore();
      }
    });

    describe.each(['EPERM', 'EINVAL', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'])(
      'when the group cannot be kept (%s)',
      (code) => {
        posixOnly('overwrites the file in place', async () => {
          const version = await save('/shared.txt', 'one');
          const file = path.join(rootPath, 'shared.txt');
          fs.chmodSync(file, 0o640);
          const { ino, gid } = fs.statSync(file);
          const refused = await refuseGroup(gid, code);
          try {
            expect(
              await provider.saveFileIfVersion('/shared.txt', 'stale', 'not-the-version')
            ).toFailWithDetail(/changed/, expect.objectContaining({ code: 'version-conflict' }));
            expect(await provider.saveFileIfVersion('/shared.txt', 'two', version)).toSucceed();
            expect(refused.chown).toHaveBeenCalledWith(-1, gid);
          } finally {
            refused.restore();
          }
          expect(fs.readdirSync(rootPath)).toEqual(['shared.txt']);
          expect(fs.readFileSync(file, 'utf8')).toBe('two');
          expect(fs.statSync(file)).toEqual(expect.objectContaining({ ino, gid }));
          expect(fs.statSync(file).mode % 0o1000).toBe(0o640);
        });
      }
    );

    posixOnly('leaves the file as it was when giving it a group fails otherwise', async () => {
      await save('/shared.txt', 'one');
      const { gid } = fs.statSync(path.join(rootPath, 'shared.txt'));
      const refused = await refuseGroup(gid, 'EIO');
      try {
        expect(await provider.saveFile('/shared.txt', 'two')).toFailWith(/shared\.txt: EIO/);
      } finally {
        refused.restore();
      }
      expect(fs.readdirSync(rootPath)).toEqual(['shared.txt']);
      expect(fs.readFileSync(path.join(rootPath, 'shared.txt'), 'utf8')).toBe('one');
    });

    posixOnly('does not carry setuid, setgid or sticky bits to the replacement', async () => {
      await save('/run.sh', 'one');
      fs.chmodSync(path.join(rootPath, 'run.sh'), 0o6750);
      await save('/run.sh', 'two');
      expect(fs.statSync(path.join(rootPath, 'run.sh')).mode % 0o10000).toBe(0o750);
    });

    test('refuses to replace a file with other hard links', async () => {
      await save('/target.txt', 'target');
      fs.linkSync(path.join(rootPath, 'target.txt'), path.join(rootPath, 'other.txt'));
      expect(await provider.saveFile('/target.txt', 'x')).toFailWith(/target\.txt: has other hard links/);
      expect(fs.readFileSync(path.join(rootPath, 'other.txt'), 'utf8')).toBe('target');
      expect(fs.readFileSync(path.join(rootPath, 'target.txt'), 'utf8')).toBe('target');
    });

    test('reports a target it cannot inspect', async () => {
      await save('/file.txt', 'x');
      expect(await provider.saveFile('/file.txt/child.txt', 'y')).toFailWith(/child\.txt: .*ENOTDIR/);
    });

    test('does not find an item reserved for temporary files', async () => {
      fs.mkdirSync(path.join(rootPath, 'd.fgv-storage-tmp'));
      fs.writeFileSync(path.join(rootPath, 'd.fgv-storage-tmp', 'f.json'), 'partial');
      expect(await provider.getFile('/d.fgv-storage-tmp/f.json')).toFailWith(/not found/);
      expect(await provider.getItem('/d.fgv-storage-tmp')).toFailWith(/not found/);
      expect(await provider.getChildren('/d.fgv-storage-tmp')).toFailWith(/not found/);
    });

    test('does not reserve a name with the suffix in the middle', async () => {
      await save('/a.fgv-storage-tmp.json', 'one');
      expect(await provider.getFile('/a.fgv-storage-tmp.json')).toSucceed();
      expect(await provider.getChildren('/')).toSucceedAndSatisfy((children) => {
        expect(children.map((child) => child.path)).toEqual(['/a.fgv-storage-tmp.json']);
      });
    });

    test('checks a long run of dots and spaces in linear time', async () => {
      // Quadratic trimming would take tens of seconds on this name and hit the test timeout.
      const name = `/${'. '.repeat(200000)}x`;
      expect(await provider.getFile(name)).toFailWith(/not found|ENAMETOOLONG/i);
    });

    test('leaves a name that ends like a temporary file out of listings, trailing dots aside', async () => {
      fs.writeFileSync(path.join(rootPath, '.a.txt.1234.fgv-storage-tmp.'), 'partial');
      expect(await provider.getChildren('/')).toSucceedWith([]);
      expect(await provider.getFile('/.a.txt.1234.fgv-storage-tmp.')).toFailWith(/not found/);
    });

    test('leaves a write that is in progress out of directory listings', async () => {
      await save('/a.txt', 'one');
      fs.writeFileSync(path.join(rootPath, '.a.txt.1234.fgv-storage-tmp'), 'partial');
      expect(await provider.getChildren('/')).toSucceedAndSatisfy((children) => {
        expect(children.map((child) => child.path)).toEqual(['/a.txt']);
      });
    });
  });

  describe('createStorageRoutes', () => {
    let app: Hono;

    beforeEach(() => {
      app = createStorageRoutes({ providers: new FsStorageProviderFactory({ rootPath }) });
    });

    async function put(body: Record<string, unknown>, on: Hono = app): Promise<Response> {
      return on.request('/file', { method: 'PUT', body: JSON.stringify({ path: '/a.txt', ...body }) });
    }

    async function versionOf(response: Response): Promise<string> {
      return ((await response.json()) as { version: string }).version;
    }

    test('says that the provider supports versions', async () => {
      const response = await app.request('/tree/children?path=/');
      await expect(response.json()).resolves.toEqual({ path: '/', children: [], versioned: true });
    });

    test('answers a stale save with 409 and the current version', async () => {
      const stale = await versionOf(await put({ contents: 'one', ifVersion: null }));
      const currentVersion = await versionOf(await put({ contents: 'two', ifVersion: stale }));

      const response = await put({ contents: 'three', ifVersion: stale });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: expect.stringMatching(/file has changed/),
        code: 'version-conflict',
        currentVersion
      });
      const read = await app.request('/file?path=/a.txt');
      await expect(read.json()).resolves.toMatchObject({ contents: 'two', version: currentVersion });
    });

    test('answers a stale delete with 409, and a current one with 200', async () => {
      const stale = await versionOf(await put({ contents: 'one' }));
      const current = await versionOf(await put({ contents: 'two' }));
      const remove = async (version: string): Promise<Response> =>
        app.request(`/file?path=/a.txt&ifVersion=${version}`, { method: 'DELETE' });

      const refused = await remove(stale);
      expect(refused.status).toBe(409);
      await expect(refused.json()).resolves.toMatchObject({
        code: 'version-conflict',
        currentVersion: current
      });
      await expect((await remove(current)).json()).resolves.toEqual({ deleted: true });
      await expect((await remove(current)).json()).resolves.toEqual({ deleted: false });
    });

    test('rejects an ifVersion of the wrong type', async () => {
      expect((await put({ contents: 'one', ifVersion: 7 })).status).toBe(400);
    });

    test('requires a version only when told to', async () => {
      const strict = createStorageRoutes({
        providers: new FsStorageProviderFactory({ rootPath }),
        requireVersion: true
      });
      const refused = await put({ contents: 'one' }, strict);
      expect(refused.status).toBe(428);
      await expect(refused.json()).resolves.toMatchObject({ code: 'version-required' });

      const created = await put({ contents: 'one', ifVersion: null }, strict);
      expect(created.status).toBe(200);
      const version = await versionOf(created);
      expect((await strict.request('/file?path=/a.txt', { method: 'DELETE' })).status).toBe(428);
      expect(
        (await strict.request(`/file?path=/a.txt&ifVersion=${version}`, { method: 'DELETE' })).status
      ).toBe(200);
    });
  });

  describe('with a provider that does not support them', () => {
    let app: Hono;

    beforeEach(() => {
      const unsupported = async (): Promise<Result<never>> => fail('not used');
      const basic: IHttpStorageProvider = {
        getItem: unsupported,
        getChildren: async () => succeed([]),
        getFile: unsupported,
        saveFile: async (itemPath, contents) => succeed({ path: itemPath, contents }),
        deleteFile: async () => succeed(true),
        createDirectory: unsupported,
        sync: unsupported
      };
      expect(isConditionalStorageProvider(basic)).toBe(false);
      app = createStorageRoutes({ providers: { forNamespace: () => succeed(basic) } });
    });

    test('does not claim support', async () => {
      const response = await app.request('/tree/children?path=/');
      await expect(response.json()).resolves.toEqual({ path: '/', children: [] });
    });

    test('refuses a conditional write instead of ignoring the condition', async () => {
      const save = await app.request('/file', {
        method: 'PUT',
        body: JSON.stringify({ path: '/a.txt', contents: 'x', ifVersion: 'v1' })
      });
      expect(save.status).toBe(400);
      await expect(save.json()).resolves.toEqual({
        error: expect.stringMatching(/does not support conditional writes/)
      });
      const remove = await app.request('/file?path=/a.txt&ifVersion=v1', { method: 'DELETE' });
      expect(remove.status).toBe(404);
      await expect(remove.json()).resolves.toEqual({
        error: expect.stringMatching(/does not support conditional writes/)
      });
    });
  });
});
