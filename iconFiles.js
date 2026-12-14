// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Gio,
    GLib,
    Shell,
} from './dependencies/gi.js';

// Time to wait for an icon file to be written completely, in ms
const SETTLE_TIME = 300;

/**
 * Keeps the icons of apps given by a file (Icon=/path/to/icon.svg in the
 * .desktop file) up to date when that file is overwritten.
 *
 * The shell keeps every image it loaded for good, keyed by the file path:
 * an icon file overwritten in place shows the old image until the next
 * login, even in icons made from scratch. So every icon file an app icon
 * is made from gets watched; once it changed, the icons are made from its
 * new content instead (a Gio.BytesIcon, which the shell doesn't keep), and
 * the onChanged callback lets the dock make its icons again.
 */
export class IconFilesWatcher {
    /**
     * @param {Function} onChanged - Called with the path of a changed icon file
     */
    constructor(onChanged) {
        this._onChanged = onChanged;
        // path -> {monitor, mtime, freshIcon, settleId}
        this._files = new Map();

        const watcher = this;
        this._originalCreateIconTexture = Shell.App.prototype.create_icon_texture;
        const original = this._originalCreateIconTexture;
        Shell.App.prototype.create_icon_texture = function (...args) {
            /* eslint-disable no-invalid-this */
            const icon = original.call(this, ...args);
            const fresh = watcher.freshIcon(icon?.gicon);
            if (fresh)
                icon.gicon = fresh;
            return icon;
            /* eslint-enable no-invalid-this */
        };
    }

    /**
     * @param {Gio.Icon} gicon - The icon an app shows
     * @returns {boolean} whether it is made from the given file
     */
    static isFromFile(gicon, path) {
        return gicon instanceof Gio.FileIcon && gicon.get_file().get_path() === path;
    }

    /**
     * @param {Gio.Icon} gicon - The icon an app shows
     * @returns {?Gio.Icon} the icon to show instead, as its file changed
     */
    freshIcon(gicon) {
        if (!(gicon instanceof Gio.FileIcon))
            return null;
        const file = gicon.get_file();
        const path = file.get_path();
        if (!path)
            return null;

        const entry = this._files.get(path);
        if (entry)
            return entry.freshIcon;

        // First seen. A file changed since the shell started may have been
        // loaded by it before: its content is read right away then.
        let monitor = null;
        try {
            monitor = file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            monitor.connect('changed', () => this._queueCheck(path));
        } catch (e) {
            logError(e, `Cannot watch icon file ${path}`);
        }
        const newEntry = {
            file,
            monitor,
            mtime: getMtime(file),
            freshIcon: null,
            settleId: 0,
        };
        this._files.set(path, newEntry);
        if (newEntry.mtime !== null && newEntry.mtime > getShellStartTime())
            newEntry.freshIcon = loadIcon(file);
        return newEntry.freshIcon;
    }

    _queueCheck(path) {
        const entry = this._files.get(path);
        if (!entry)
            return;
        if (entry.settleId)
            GLib.source_remove(entry.settleId);
        entry.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_TIME, () => {
            entry.settleId = 0;
            this._check(path, entry);
            return GLib.SOURCE_REMOVE;
        });
    }

    _check(path, entry) {
        const mtime = getMtime(entry.file);
        if (mtime === null || mtime === entry.mtime)
            return;
        const icon = loadIcon(entry.file);
        if (!icon)
            return;
        entry.freshIcon = icon;
        entry.mtime = mtime;
        this._onChanged(path);
    }

    destroy() {
        Shell.App.prototype.create_icon_texture = this._originalCreateIconTexture;
        for (const entry of this._files.values()) {
            if (entry.settleId)
                GLib.source_remove(entry.settleId);
            entry.monitor?.cancel();
        }
        this._files.clear();
    }
}

/**
 * @param {Gio.File} file - An icon file
 * @returns {?Gio.Icon} its current content, which the shell doesn't keep
 */
function loadIcon(file) {
    try {
        const [bytes] = file.load_bytes(null);
        return Gio.BytesIcon.new(bytes);
    } catch (e) {
        logError(e, `Cannot read icon file ${file.get_path()}`);
        return null;
    }
}

/**
 * @param {Gio.File} file - A file
 * @returns {?number} when it was last changed in s, null if it can't be read
 */
function getMtime(file) {
    try {
        const info = file.query_info('time::modified,time::modified-usec',
            Gio.FileQueryInfoFlags.NONE, null);
        return Number(info.get_attribute_uint64('time::modified')) +
            info.get_attribute_uint32('time::modified-usec') / 1e6;
    } catch {
        return null;
    }
}

let shellStartTime = null;

/**
 * @returns {number} when the shell process started, in s since the epoch
 */
function getShellStartTime() {
    if (shellStartTime !== null)
        return shellStartTime;
    shellStartTime = 0;
    try {
        const decoder = new TextDecoder();
        const [, stat] = GLib.file_get_contents('/proc/self/stat');
        // The fields after the command name (which may hold spaces); the
        // start time is the 22nd field, in clock ticks since the boot
        const fields = decoder.decode(stat).split(')').pop().trim().split(' ');
        const startTicks = Number(fields[19]);
        const [, procStat] = GLib.file_get_contents('/proc/stat');
        const bootTime = Number(decoder.decode(procStat).match(/^btime (\d+)$/m)[1]);
        if (startTicks && bootTime)
            shellStartTime = bootTime + startTicks / 100;
    } catch (e) {
        logError(e, 'Cannot tell when the shell started');
    }
    return shellStartTime;
}
