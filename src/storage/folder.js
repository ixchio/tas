/**
 * A plain folder as storage: a USB disk, a NAS share, or a folder that Google
 * Drive, OneDrive or Dropbox keeps in sync. tas writes encrypted chunks there and
 * the sync app carries them to the cloud, which needs no login inside tas.
 */

import fs from 'fs';
import path from 'path';

function missing(key) {
    const error = new Error(`${key} is not in the folder`);
    error.response = { status: 404 };
    return error;
}

export class FolderStore {
    constructor({ directory }) {
        if (!directory) throw new Error('Folder storage needs a directory');
        this.directory = path.resolve(directory);
    }

    pathFor(key) {
        const target = path.resolve(this.directory, key);
        if (target !== this.directory && !target.startsWith(this.directory + path.sep)) {
            throw new Error(`Refusing to leave the storage folder: ${key}`);
        }
        return target;
    }

    async put(key, filePath) {
        const target = this.pathFor(key);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const partial = `${target}.partial`;
        fs.copyFileSync(filePath, partial);
        fs.renameSync(partial, target); // a half-copied chunk never looks complete
    }

    async get(key) {
        try { return fs.readFileSync(this.pathFor(key)); } catch (error) {
            if (error.code === 'ENOENT') throw missing(key);
            throw error;
        }
    }

    async head(key) {
        try { return { size: fs.statSync(this.pathFor(key)).size }; } catch (error) {
            if (error.code === 'ENOENT') throw missing(key);
            throw error;
        }
    }

    async delete(key) {
        try { fs.unlinkSync(this.pathFor(key)); } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
}
