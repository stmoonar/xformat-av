// OPFSFS: an Emscripten file system whose files are OPFS files opened with createSyncAccessHandle().
//
// Output written by the engine goes straight to disk at the requested position, so it never piles up in
// wasm memory (MEMFS keeps the whole file in memory, and growing it copies). Emscripten's own OPFS backend
// (WasmFS) needs pthreads, which needs SharedArrayBuffer, which needs cross-origin isolation; this one does not.
//
// createSyncAccessHandle() is asynchronous but open() inside wasm is synchronous, so all handles are
// opened before the job starts: one per declared output, plus a few spare ones for files the engine
// creates on its own. mknod takes a spare handle; running out gives ENOSPC.

// Emscripten errno values (wasm libc)
const EPERM = 63;
const ENOENT = 44;
const EINVAL = 28;
const EEXIST = 20;
const ENOSPC = 51;
const EIO = 29;

const DIR_MODE = 0o40777;
const FILE_MODE = 0o100666;

/**
 * @param {any} FS Emscripten FS object
 * @param {{ onQuotaExceeded?: () => void, positionOffset?: number }} [hooks]
 *   positionOffset: test-only; added to every write / read position to exercise offsets beyond 4 GB
 */
export function createOPFSFS(FS, hooks = {}) {
  const offset = hooks.positionOffset || 0;

  const ioError = (e) => {
    if (e && (e.name === "QuotaExceededError" || e.code === 22)) {
      hooks.onQuotaExceeded?.();
      return new FS.ErrnoError(ENOSPC);
    }
    return new FS.ErrnoError(EIO);
  };

  const sizeOf = (node) => (node.entry ? Math.max(0, node.entry.handle.getSize() - offset) : 4096);

  const OPFSFS = {
    /** mount.opts: { entries: Array<{ name: string, handle: FileSystemSyncAccessHandle, declared: boolean }> } */
    mount(mount) {
      const root = OPFSFS.createNode(null, "/", DIR_MODE, 0);
      root.pool = [];
      for (const entry of mount.opts.entries) {
        if (entry.declared) OPFSFS.createNode(root, entry.name, FILE_MODE, 0, entry);
        else root.pool.push(entry);
      }
      if (offset) for (const entry of mount.opts.entries) entry.handle.truncate(offset);
      return root;
    },

    createNode(parent, name, mode, dev, entry) {
      const node = FS.createNode(parent, name, mode, dev);
      node.mode = mode;
      node.node_ops = OPFSFS.node_ops;
      node.stream_ops = OPFSFS.stream_ops;
      node.atime = node.mtime = node.ctime = Date.now();
      if (FS.isDir(mode)) {
        node.contents = {};
      } else {
        node.entry = entry;
        entry.node = node;
        entry.currentName = name;
      }
      if (parent) parent.contents[name] = node;
      return node;
    },

    rootOf(node) {
      while (node.parent !== node) node = node.parent;
      return node;
    },

    node_ops: {
      getattr(node) {
        const size = sizeOf(node);
        return {
          dev: 1,
          ino: node.id,
          mode: node.mode,
          nlink: 1,
          uid: 0,
          gid: 0,
          rdev: 0,
          size,
          atime: new Date(node.atime),
          mtime: new Date(node.mtime),
          ctime: new Date(node.ctime),
          blksize: 4096,
          blocks: Math.ceil(size / 4096),
        };
      },
      setattr(node, attr) {
        for (const key of ["mode", "atime", "mtime", "ctime"]) if (attr[key] != null) node[key] = attr[key];
        if (attr.size !== undefined && node.entry) {
          try {
            node.entry.handle.truncate(attr.size + offset);
          } catch (e) {
            throw ioError(e);
          }
        }
      },
      lookup() {
        throw new FS.ErrnoError(ENOENT);
      },
      mknod(parent, name, mode, dev) {
        if (parent.contents[name]) throw new FS.ErrnoError(EEXIST);
        if (FS.isDir(mode)) return OPFSFS.createNode(parent, name, mode, dev);
        if (!FS.isFile(mode)) throw new FS.ErrnoError(EPERM);
        const root = OPFSFS.rootOf(parent);
        const entry = root.pool.shift();
        if (!entry) throw new FS.ErrnoError(ENOSPC);
        entry.handle.truncate(offset);
        return OPFSFS.createNode(parent, name, mode, dev, entry);
      },
      rename(oldNode, newDir, newName) {
        const existing = newDir.contents[newName];
        if (existing) {
          if (FS.isDir(existing.mode)) throw new FS.ErrnoError(EPERM);
          OPFSFS.node_ops.unlink(newDir, newName);
        }
        delete oldNode.parent.contents[oldNode.name];
        newDir.contents[newName] = oldNode;
        oldNode.name = newName;
        oldNode.parent = newDir;
        if (oldNode.entry) oldNode.entry.currentName = newName;
      },
      unlink(parent, name) {
        const node = parent.contents[name];
        if (!node) throw new FS.ErrnoError(ENOENT);
        delete parent.contents[name];
        if (node.entry) {
          node.entry.handle.truncate(offset);
          node.entry.currentName = null;
          node.entry.node = null;
          OPFSFS.rootOf(parent).pool.push(node.entry);
        }
      },
      rmdir(parent, name) {
        const node = parent.contents[name];
        if (!node) throw new FS.ErrnoError(ENOENT);
        if (Object.keys(node.contents).length) throw new FS.ErrnoError(55);
        delete parent.contents[name];
      },
      readdir(node) {
        return [".", "..", ...Object.keys(node.contents)];
      },
      symlink() {
        throw new FS.ErrnoError(EPERM);
      },
    },

    stream_ops: {
      read(stream, buffer, off, length, position) {
        const handle = stream.node.entry.handle;
        try {
          return handle.read(buffer.subarray(off, off + length), { at: position + offset });
        } catch (e) {
          throw ioError(e);
        }
      },
      write(stream, buffer, off, length, position) {
        const handle = stream.node.entry.handle;
        try {
          const n = handle.write(buffer.subarray(off, off + length), { at: position + offset });
          stream.node.mtime = Date.now();
          return n;
        } catch (e) {
          throw ioError(e);
        }
      },
      llseek(stream, off, whence) {
        let position = off;
        if (whence === 1) position += stream.position;
        else if (whence === 2 && FS.isFile(stream.node.mode)) position += sizeOf(stream.node);
        if (position < 0) throw new FS.ErrnoError(EINVAL);
        return position;
      },
      fsync(stream) {
        stream.node.entry?.handle.flush();
        return 0;
      },
    },
  };
  return OPFSFS;
}
