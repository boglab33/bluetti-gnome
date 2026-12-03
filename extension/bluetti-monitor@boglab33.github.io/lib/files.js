// Asynchronous file helpers, so the shell never blocks on disk access.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export function cacheFile(name) {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_cache_dir(), 'bluetti-monitor', name]));
}

function makeDirectory(dir) {
    return new Promise((resolve, reject) => {
        dir.make_directory_async(GLib.PRIORITY_DEFAULT, null, (d, res) => {
            try {
                d.make_directory_finish(res);
                resolve();
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    resolve();
                else
                    reject(e);
            }
        });
    });
}

export async function writeFile(file, bytes, cancellable = null) {
    await makeDirectory(file.get_parent()); // ~/.cache itself exists
    await new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION,
            cancellable, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export function readFile(file) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(null, (f, res) => {
            try {
                resolve(f.load_contents_finish(res)[1]);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// Seconds since the file was modified, or null if it does not exist.
export function fileAge(file) {
    return new Promise(resolve => {
        file.query_info_async('time::modified', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (f, res) => {
            try {
                const info = f.query_info_finish(res);
                resolve(GLib.get_real_time() / 1e6 - info.get_modification_date_time().to_unix());
            } catch {
                resolve(null);
            }
        });
    });
}

export function fileExists(path) {
    return fileAge(Gio.File.new_for_path(path)).then(age => age !== null);
}
