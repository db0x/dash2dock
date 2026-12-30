// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Gio,
    GioUnix,
    GLib,
    GObject,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    Main,
    Search,
    ShellMountOperation,
} from './dependencies/shell/ui.js';

import {
    AppIcons,
    Docking,
    Magnification,
    Theming,
    Utils,
} from './imports.js';

import {Extension} from './dependencies/shell/extensions/extension.js';

// Use __ () and N__() for the extension gettext domain, and reuse
// the shell domain with the default _() and N_()
const {gettext: __} = Extension;

const {signals: Signals} = imports;

const FALLBACK_REMOVABLE_MEDIA_ICON = 'drive-removable-media';
const FALLBACK_TRASH_ICON = 'user-trash';
const FALLBACK_SEARCH_ICON = 'system-search-symbolic';
const FILE_MANAGER_DESKTOP_APP_ID = 'org.gnome.Nautilus.desktop';
const ATTRIBUTE_METADATA_CUSTOM_ICON = 'metadata::custom-icon';
const TRASH_URI = 'trash://';
const UPDATE_TRASH_DELAY = 1000;
const LAUNCH_HANDLER_MAX_WAIT = 200;

const NautilusFileOperations2Interface = '<node>\
    <interface name="org.gnome.Nautilus.FileOperations2">\
        <method name="EmptyTrash">\
            <arg type="b" name="ask_confirmation" direction="in"/>\
            <arg type="a{sv}" name="platform_data" direction="in"/>\
        </method>\
    </interface>\
</node>';

const NautilusFileOperations2ProxyInterface =
    Gio.DBusProxy.makeProxyWrapper(NautilusFileOperations2Interface);

const Labels = Object.freeze({
    LOCATION_WINDOWS: Symbol('location-windows'),
    WINDOWS_CHANGED: Symbol('windows-changed'),
});

const GJS_SUPPORTS_FILE_IFACE_PROMISES = imports.system.version >= 17101;

if (GJS_SUPPORTS_FILE_IFACE_PROMISES) {
    Gio._promisify(Gio.File.prototype, 'query_info_async');
    Gio._promisify(Gio.File.prototype, 'query_default_handler_async');
}


/**
 *
 */
function makeNautilusFileOperationsProxy() {
    const proxy = new NautilusFileOperations2ProxyInterface(
        Gio.DBus.session,
        'org.gnome.Nautilus',
        '/org/gnome/Nautilus/FileOperations2', (_p, error) => {
            if (error)
                logError(error, 'Error connecting to Nautilus');
        }
    );

    proxy.platformData = params => {
        const defaultParams = {
            parentHandle: '',
            timestamp: global.get_current_time(),
            windowPosition: 'center',
        };
        const {parentHandle, timestamp, windowPosition} = {
            ...defaultParams,
            ...params,
        };

        return {
            'parent-handle': new GLib.Variant('s', parentHandle),
            'timestamp': new GLib.Variant('u', timestamp),
            'window-position': new GLib.Variant('s', windowPosition),
        };
    };

    return proxy;
}

export const LocationAppInfo = GObject.registerClass({
    Implements: [Gio.AppInfo],
    Properties: {
        'location': GObject.ParamSpec.object(
            'location', 'location', 'location',
            GObject.ParamFlags.READWRITE,
            Gio.File.$gtype),
        'name': GObject.ParamSpec.string(
            'name', 'name', 'name',
            GObject.ParamFlags.READWRITE,
            null),
        'icon': GObject.ParamSpec.object(
            'icon', 'icon', 'icon',
            GObject.ParamFlags.READWRITE,
            Gio.Icon.$gtype),
        'cancellable': GObject.ParamSpec.object(
            'cancellable', 'cancellable', 'cancellable',
            GObject.ParamFlags.READWRITE,
            Gio.Cancellable.$gtype),
    },
}, class LocationAppInfo extends GioUnix.DesktopAppInfo {
    static get GJS_BINARY_PATH() {
        if (!this._gjsBinaryPath)
            this._gjsBinaryPath = GLib.find_program_in_path('gjs');

        return this._gjsBinaryPath;
    }

    list_actions() {
        return [];
    }

    get_action_name() {
        return null;
    }

    get_boolean() {
        return false;
    }

    vfunc_dup() {
        return new LocationAppInfo({
            location: this.location,
            name: this.name,
            icon: this.icon,
            cancellable: this.cancellable,
        });
    }

    vfunc_equal(other) {
        if (this.location)
            return this.location.equal(other?.location);

        return this.name === other.name &&
            (this.icon ? this.icon.equal(other?.icon) : !other?.icon);
    }

    vfunc_get_id() {
        return 'location:%s'.format(this.location?.get_uri());
    }

    vfunc_get_name() {
        return this.name;
    }

    vfunc_get_description() {
        return null;
    }

    vfunc_get_executable() {
        return null;
    }

    vfunc_get_icon() {
        return this.icon;
    }

    vfunc_launch(files, context) {
        if (files?.length) {
            throw new GLib.Error(Gio.IOErrorEnum,
                Gio.IOErrorEnum.NOT_SUPPORTED, 'Launching with files not supported');
        }

        return this.getHandlerApp().launch_uris([this.location.get_uri()], context);
    }

    vfunc_supports_uris() {
        return false;
    }

    vfunc_supports_files() {
        return false;
    }

    vfunc_launch_uris(uris, context) {
        return this.launch(uris, context);
    }

    vfunc_should_show() {
        return true;
    }

    vfunc_set_as_default_for_type() {
        throw new GLib.Error(Gio.IOErrorEnum,
            Gio.IOErrorEnum.NOT_SUPPORTED, 'Not supported');
    }

    vfunc_set_as_default_for_extension() {
        throw new GLib.Error(Gio.IOErrorEnum,
            Gio.IOErrorEnum.NOT_SUPPORTED, 'Not supported');
    }

    vfunc_add_supports_type() {
        throw new GLib.Error(Gio.IOErrorEnum,
            Gio.IOErrorEnum.NOT_SUPPORTED, 'Not supported');
    }

    vfunc_can_remove_supports_type() {
        return false;
    }

    vfunc_remove_supports_type() {
        return false;
    }

    vfunc_can_delete() {
        return false;
    }

    vfunc_do_delete() {
        return false;
    }

    vfunc_get_commandline() {
        try {
            return this.getHandlerApp().get_commandline();
        } catch {
            return this._getFallbackCommandLine();
        }
    }

    vfunc_get_display_name() {
        return this.name;
    }

    vfunc_set_as_last_used_for_type() {
        throw new GLib.Error(Gio.IOErrorEnum,
            Gio.IOErrorEnum.NOT_SUPPORTED, 'Not supported');
    }

    vfunc_get_supported_types() {
        return [];
    }

    _getFallbackCommandLine() {
        return `gio open ${this.location?.get_uri()}`;
    }

    async _queryLocationIcons(params) {
        const icons = {standard: null, custom: null};
        if (!this.location)
            return icons;

        const cancellable = params.cancellable ?? this.cancellable;
        const iconsQuery = [];
        if (params?.standard)
            iconsQuery.push(Gio.FILE_ATTRIBUTE_STANDARD_ICON);

        if (params?.custom)
            iconsQuery.push(ATTRIBUTE_METADATA_CUSTOM_ICON);

        if (!iconsQuery.length)
            throw new Error('Invalid Query Location Icons parameters');

        let info;
        try {
            if (!GJS_SUPPORTS_FILE_IFACE_PROMISES) {
                Gio._promisify(this.location.constructor.prototype,
                    'query_info_async', 'query_info_finish');
            }
            info = await this.location.query_info_async(
                iconsQuery.join(','),
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_LOW, cancellable);
            if (info.has_attribute(Gio.FILE_ATTRIBUTE_STANDARD_ICON))
                icons.standard = info.get_icon();
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ||
                e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_MOUNTED))
                return icons;
            throw e;
        }

        const customIcon = info.get_attribute_string(ATTRIBUTE_METADATA_CUSTOM_ICON);
        if (customIcon) {
            const customIconFile = GLib.uri_parse_scheme(customIcon)
                ? Gio.File.new_for_uri(customIcon) : Gio.File.new_for_path(customIcon);
            const iconFileInfo = await customIconFile.query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_LOW, cancellable);

            if (iconFileInfo.get_file_type() === Gio.FileType.REGULAR)
                icons.custom = Gio.FileIcon.new(customIconFile);
        }

        return icons;
    }

    async _updateLocationIcon(params = {standard: true, custom: true}) {
        const cancellable = new Utils.CancellableChild(this.cancellable);

        try {
            this._updateIconCancellable?.cancel();
            this._updateIconCancellable = cancellable;

            const icons = await this._queryLocationIcons({cancellable, ...params});
            const icon = icons.custom ?? icons.standard;

            if (icon && !icon.equal(this.icon))
                this.icon = icon;
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'Impossible to update icon for %s'.format(this.get_id()));
        } finally {
            cancellable.cancel();
            if (this._updateIconCancellable === cancellable)
                delete this._updateIconCancellable;
        }
    }

    async _getHandlerAppAsync(cancellable) {
        if (!this.location)
            return null;

        try {
            if (!GJS_SUPPORTS_FILE_IFACE_PROMISES) {
                Gio._promisify(this.location.constructor.prototype,
                    'query_default_handler_async',
                    'query_default_handler_finish');
            }

            return await this.location.query_default_handler_async(
                GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_MOUNTED))
                return getFileManagerApp()?.appInfo;

            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                logError(e, 'Impossible to find an URI handler for %s'.format(
                    this.get_id()));
            }

            throw e;
        }
    }

    _getHandlerAppFromWorker(cancellable) {
        const locationsWorker = GLib.build_filenamev([
            Docking.DockManager.extension.path,
            'locationsWorker.js',
        ]);
        const locationsWorkerArgs = [LocationAppInfo.GJS_BINARY_PATH, '-m',
            locationsWorker, 'handler', this.location.get_uri(),
            '--timeout', `${LAUNCH_HANDLER_MAX_WAIT}`];
        const subProcess = Gio.Subprocess.new(locationsWorkerArgs,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);

        try {
            const [, stdOut, stdErr] = subProcess.communicate(null, cancellable);
            subProcess.wait(cancellable);
            const errorCode = subProcess.get_exit_status();
            const textDecoder = new TextDecoder();

            if (errorCode) {
                const errorLines = textDecoder.decode(stdErr.toArray()).split('\n');
                const error = new GLib.Error(Gio.IOErrorEnum,
                    errorCode === GLib.MAXUINT8 ? 0 : errorCode, errorLines[0]);
                error.stack = `${errorLines.slice(3).join('\n')}${error.stack}`;
                throw error;
            }

            const desktopId = textDecoder.decode(stdOut.toArray()).trim();
            const handlerApp = Shell.AppSystem.get_default().lookup_app(desktopId)?.appInfo;
            return handlerApp;
        } finally {
            subProcess.force_exit();
        }
    }

    getHandlerApp() {
        if (this._handlerApp)
            return this._handlerApp;

        if (!this.location)
            return null;

        const cancellable = new Utils.CancellableChild(this.cancellable);

        try {
            if (LocationAppInfo.GJS_BINARY_PATH)
                this._handlerApp = this._getHandlerAppFromWorker(cancellable);
            else
                this._handlerApp = this.location.query_default_handler(cancellable);

            if (!this._handlerApp) {
                throw new GLib.Error(Gio.IOErrorEnum,
                    Gio.IOErrorEnum.NOT_FOUND, `Handler for ${this.location} not found`);
            }
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_MOUNTED))
                return getFileManagerApp()?.appInfo;

            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                logError(e, 'Impossible to find an URI handler for %s'.format(
                    this.get_id()));
            }

            throw e;
        }

        return this._handlerApp;
    }

    destroy() {
        this.location = null;
        this.icon = null;
        this.name = null;
        this._handlerApp = null;
        this.cancellable?.cancel();
    }
});

const RemovableAction = Object.freeze({
    MOUNT: 'mount',
    UNMOUNT: 'unmount',
    EJECT: 'eject',
});

const MountableVolumeAppInfo = GObject.registerClass({
    Implements: [Gio.AppInfo],
    Properties: {
        'volume': GObject.ParamSpec.object(
            'volume', 'volume', 'volume',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            Gio.Volume.$gtype),
        'mount': GObject.ParamSpec.object(
            'mount', 'mount', 'mount',
            GObject.ParamFlags.READWRITE,
            Gio.Mount.$gtype),
        'busy': GObject.ParamSpec.boolean(
            'busy', 'busy', 'busy',
            GObject.ParamFlags.READWRITE,
            false),
    },
},
class MountableVolumeAppInfo extends LocationAppInfo {
    _init(volume, cancellable = null) {
        super._init({
            volume,
            cancellable,
        });

        this._signalsHandler = new Utils.GlobalSignalsHandler();

        const updateAndMonitor = () => {
            this._update();
            this._monitorChanges();
        };
        updateAndMonitor();
        this._mountChanged = this.connect('notify::mount', updateAndMonitor);

        if (!this.mount && this.volume.get_identifier('class') === 'network') {
            // For some devices the mount point isn't advertised promptly
            // even if it's already existing, and there's no signaling about
            this._lazyUpdater = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                this._update();
                delete this._lazyUpdater;
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    get busy() {
        return !!this._currentAction;
    }

    get currentAction() {
        return this._currentAction;
    }

    destroy() {
        if (this._lazyUpdater) {
            GLib.source_remove(this._lazyUpdater);
            delete this._lazyUpdater;
        }
        this.disconnect(this._mountChanged);
        this.mount = null;
        this._signalsHandler.destroy();

        super.destroy();
    }

    vfunc_dup() {
        return new MountableVolumeAppInfo({
            volume: this.volume,
            cancellable: this.cancellable,
        });
    }

    vfunc_get_id() {
        const uuid = this.mount?.get_uuid() ?? this.volume.get_uuid();
        return uuid ? 'mountable-volume:%s'.format(uuid) : super.vfunc_get_id();
    }

    vfunc_equal(other) {
        if (this.volume === other?.volume && this.mount === other?.mount)
            return true;

        return this.get_id() === other?.get_id();
    }

    list_actions() {
        const actions = [];
        const {mount} = this;

        if (mount) {
            if (this.mount.can_unmount())
                actions.push(RemovableAction.UNMOUNT);
            if (this.mount.can_eject())
                actions.push(RemovableAction.EJECT);

            return actions;
        }

        if (this.volume.can_mount())
            actions.push(RemovableAction.MOUNT);
        if (this.volume.can_eject())
            actions.push(RemovableAction.EJECT);

        return actions;
    }

    get_action_name(action) {
        switch (action) {
        case RemovableAction.MOUNT:
            return __('Mount');
        case RemovableAction.UNMOUNT:
            return __('Unmount');
        case RemovableAction.EJECT:
            return __('Eject');
        default:
            return null;
        }
    }

    vfunc_launch(files, context) {
        if (this.mount || files?.length)
            return super.vfunc_launch(files, context);

        this.mountAndLaunch(files, context);
        return true;
    }

    _update() {
        this.mount = this.volume.get_mount();

        const removable = this.mount ?? this.volume;
        this.name = removable.get_name();
        this.icon = removable.get_icon();

        this.location = this.mount?.get_default_location() ??
            this.volume.get_activation_root();

        this._updateLocationIcon({custom: true});
    }

    _monitorChanges() {
        this._signalsHandler.destroy();

        const removable = this.mount ?? this.volume;
        this._signalsHandler.add(removable, 'changed', () => this._update());

        if (this.mount) {
            this._signalsHandler.add(this.mount, 'pre-unmount', () => this._update());
            this._signalsHandler.add(this.mount, 'unmounted', () => this._update());
        }
    }

    async mountAndLaunch(files, context) {
        if (this.mount)
            return super.vfunc_launch(files, context);

        try {
            await this.launchAction(RemovableAction.MOUNT);
            if (!this.mount) {
                throw new Error('No mounted location to open for %s'.format(
                    this.get_id()));
            }

            return super.vfunc_launch(files, context);
        } catch (e) {
            logError(e, 'Mount and launch %s'.format(this.get_id()));
            return false;
        }
    }

    _notifyActionError(action, message) {
        switch (action) {
        case RemovableAction.MOUNT:
            global.notify_error(__('Failed to mount “%s”').format(
                this.get_name()), message);
            break;

        case RemovableAction.UNMOUNT:
            global.notify_error(__('Failed to unmount “%s”').format(
                this.get_name()), message);
            break;

        case RemovableAction.EJECT:
            global.notify_error(__('Failed to eject “%s”').format(
                this.get_name()), message);
            break;
        }
    }

    async launchAction(action) {
        if (!this.list_actions().includes(action))
            throw new Error('Action %s is not supported by %s', action, this);

        switch (this._currentAction) {
        case RemovableAction.MOUNT:
            this._notifyActionError(action,
                __('Mount operation already in progress'));
            break;

        case RemovableAction.UNMOUNT:
            this._notifyActionError(action,
                __('Unmount operation already in progress'));
            break;

        case RemovableAction.EJECT:
            this._notifyActionError(action,
                __('Eject operation already in progress'));
            break;

        default:
            if (this._currentAction) {
                throw new Error('Another action %s is being performed in %s'.format(
                    this._currentAction, this));
            }
        }

        this._currentAction = action;
        this.notify('busy');
        const removable = this.mount ?? this.volume;
        const operation = new ShellMountOperation.ShellMountOperation(removable);
        try {
            switch (action) {
            case RemovableAction.MOUNT:
                await this.volume.mount(Gio.MountMountFlags.NONE, operation.mountOp,
                    this.cancellable);
                return true;

            case RemovableAction.UNMOUNT:
                await this.mount.unmount_with_operation(Gio.MountUnmountFlags.FORCE,
                    operation.mountOp, this.cancellable);
                return true;

            case RemovableAction.EJECT:
                await removable.eject_with_operation(Gio.MountUnmountFlags.FORCE,
                    operation.mountOp, this.cancellable);
                return true;

            default:
                logError(new Error(), 'No action %s on removable %s'.format(action,
                    removable.get_name()));
                return false;
            }
        } catch (e) {
            if (action === RemovableAction.MOUNT &&
                e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.ALREADY_MOUNTED))
                return true;
            else if (action === RemovableAction.UNMOUNT &&
                     e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_MOUNTED))
                return true;

            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED))
                this._notifyActionError(action, e.message);

            if (action === RemovableAction.MOUNT && this._isEncryptedMountError(e)) {
                delete this._currentAction;
                operation.close();
                return this.launchAction(action);
            }

            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                logError(e, 'Impossible to %s removable %s'.format(action,
                    removable.get_name()));
            }

            return false;
        } finally {
            delete this._currentAction;
            this.notify('busy');
            this._update();
            operation.close();
        }
    }

    _isEncryptedMountError(error) {
        // FIXME: we will always get G_IO_ERROR_FAILED from the gvfs udisks
        // backend, see https://bugs.freedesktop.org/show_bug.cgi?id=51271

        if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED))
            return false;

        // cryptsetup
        if (error.message.includes('No key available with this passphrase'))
            return true;

        // udisks (no password)
        if (error.message.includes('No key available to unlock device'))
            return true;

        // libblockdev wrong password opening LUKS device
        if (error.message.includes('Failed to activate device: Incorrect passphrase'))
            return true;

        // cryptsetup returns EINVAL in many cases, including wrong TCRYPT password/parameters
        if (error.message.includes('Failed to load device\'s parameters: Invalid argument') ||
            error.message.includes(`Failed to load device's parameters: ${GLib.strerror(22 /* EINVAL */)}`))
            return true;

        // cryptsetup returns EPERM when the TCRYPT header can't be decrypted
        // with the provided password/parameters.
        if (error.message.includes('Failed to load device\'s parameters: Operation not permitted') ||
            error.message.includes(`Failed to load device's parameters: ${GLib.strerror(1 /* EPERM */)}`))
            return true;

        return false;
    }
});

const TrashAppInfo = GObject.registerClass({
    Implements: [Gio.AppInfo],
    Properties: {
        'empty': GObject.ParamSpec.boolean(
            'empty', 'empty', 'empty',
            GObject.ParamFlags.READWRITE,
            true),
    },
},
class TrashAppInfo extends LocationAppInfo {
    static initPromises(file) {
        if (TrashAppInfo._promisified)
            return;

        const trashProto = file.constructor.prototype;
        Gio._promisify(Gio.FileEnumerator.prototype, 'close_async', 'close_finish');
        Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
        Gio._promisify(trashProto, 'enumerate_children_async', 'enumerate_children_finish');
        Gio._promisify(trashProto, 'query_info_async', 'query_info_finish');
        TrashAppInfo._promisified = true;
    }

    _init(cancellable = null) {
        super._init({
            location: Gio.file_new_for_uri(TRASH_URI),
            name: __('Trash'),
            icon: Gio.ThemedIcon.new(FALLBACK_TRASH_ICON),
            cancellable,
        });
        TrashAppInfo.initPromises(this.location);

        try {
            this._monitor = this.location.monitor_directory(0, this.cancellable);
            this._schedUpdateId = 0;
            this._monitorChangedId = this._monitor.connect('changed', () =>
                this._onTrashChange());
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            logError(e, 'Impossible to monitor trash');
        }
        this._updateTrash();

        this.connect('notify::empty', () => this._updateLocationIcon());
        this.notify('empty');
    }

    destroy() {
        if (this._schedUpdateId) {
            GLib.source_remove(this._schedUpdateId);
            this._schedUpdateId = 0;
        }
        this._updateTrashCancellable?.cancel();
        this._monitor?.disconnect(this._monitorChangedId);
        this._monitor = null;

        super.destroy();
    }

    list_actions() {
        return this.empty ? [] : ['empty-trash'];
    }

    get_action_name(action) {
        switch (action) {
        case 'empty-trash':
            return __('Empty Trash');
        default:
            return null;
        }
    }

    _onTrashChange() {
        if (this._schedUpdateId) {
            GLib.source_remove(this._schedUpdateId);
            this._schedUpdateId = 0;
        }

        if (this._monitor.is_cancelled())
            return;

        this._schedUpdateId = GLib.timeout_add(GLib.PRIORITY_LOW,
            UPDATE_TRASH_DELAY, () => {
                this._schedUpdateId = 0;
                this._updateTrash();
                return GLib.SOURCE_REMOVE;
            });
    }

    async _updateTrash() {
        const priority = GLib.PRIORITY_LOW;
        this._updateTrashCancellable?.cancel();
        const cancellable = new Utils.CancellableChild(this.cancellable);
        this._updateTrashCancellable = cancellable;

        try {
            const trashInfo = await this.location.query_info_async(
                Gio.FILE_ATTRIBUTE_TRASH_ITEM_COUNT,
                Gio.FileQueryInfoFlags.NONE,
                priority, cancellable);
            this.empty = !trashInfo.get_attribute_uint32(
                Gio.FILE_ATTRIBUTE_TRASH_ITEM_COUNT);
            return;
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'Impossible to get trash children from infos');
        } finally {
            cancellable.cancel();
            if (this._updateIconCancellable === cancellable)
                delete this._updateTrashCancellable;
        }

        try {
            const childrenEnumerator = await this.location.enumerate_children_async(
                Gio.FILE_ATTRIBUTE_STANDARD_TYPE, Gio.FileQueryInfoFlags.NONE,
                priority, cancellable);
            const children = await childrenEnumerator.next_files_async(1,
                priority, cancellable);
            this.empty = !children.length;

            await childrenEnumerator.close_async(priority, null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'Impossible to enumerate trash children');
        } finally {
            cancellable.cancel();
            if (this._updateIconCancellable === cancellable)
                delete this._updateTrashCancellable;
        }
    }

    launchAction(action, timestamp) {
        if (!this.list_actions().includes(action))
            throw new Error('Action %s is not supported by %s', action, this);

        const nautilus = makeNautilusFileOperationsProxy();
        const askConfirmation = true;
        nautilus.EmptyTrashRemote(askConfirmation,
            nautilus.platformData({timestamp}), (_p, error) => {
                if (error)
                    logError(error, 'Empty trash failed');
            }, this.cancellable);
    }
});

/**
 * @param shellApp
 */
function wrapWindowsBackedApp(shellApp) {
    if (shellApp._dtdData)
        throw new Error('%s has been already wrapped'.format(shellApp));

    shellApp._dtdData = {
        windows: [],
        state: undefined,
        startingWorkspace: 0,
        isFocused: false,
        proxyProperties: [],
        sources: new Set(),
        signalConnections: new Utils.GlobalSignalsHandler(),
        methodInjections: new Utils.InjectionsHandler(),
        propertyInjections: new Utils.PropertyInjectionsHandler(),
        addProxyProperties(parent, proxyProperties) {
            Object.entries(proxyProperties).forEach(([p, o]) => {
                const publicProp = o.public ? p : `_${p}`;
                const get = o.getter && o.value instanceof Function
                    ? () => this[p]() : () => this[p];
                Object.defineProperty(parent, publicProp, Object.assign({
                    get,
                    set: v => (this[p] = v),
                    configurable: true,
                    enumerable: !!o.enumerable,
                }, o.readOnly ? {set: undefined} : {}));
                if (o.value)
                    this[p] = o.value;
                this.proxyProperties.push(publicProp);
            });
        },
        destroy() {
            this.windows = [];
            this.proxyProperties = [];
            this.sources.forEach(s => GLib.source_remove(s));
            this.sources.clear();
            this.signalConnections.destroy();
            this.methodInjections.destroy();
            this.propertyInjections.destroy();
        },
    };

    shellApp._dtdData.addProxyProperties(shellApp, {
        windows: {},
        state: {},
        startingWorkspace: {},
        isFocused: {public: true},
        signalConnections: {readOnly: true},
        sources: {readOnly: true},
        checkFocused: {},
        setDtdData: {},
    });

    shellApp._setDtdData = function (data, params = {}) {
        for (const [name, value] of Object.entries(data)) {
            if (params.readOnly && name in this._dtdData)
                throw new Error('Property %s is already defined'.format(name));
            const defaultParams = {public: true, readOnly: true};
            this._dtdData.addProxyProperties(this, {
                [name]: {...defaultParams, ...params, value},
            });
        }
    };

    const m = (...args) => shellApp._dtdData.methodInjections.add(shellApp, ...args);
    const p = (...args) => shellApp._dtdData.propertyInjections.add(shellApp, ...args);

    // mi is Method injector, pi is Property injector
    shellApp._setDtdData({mi: m, pi: p}, {public: false});

    m('get_state', () => shellApp._state ?? shellApp._getStateByWindows());
    p('state', {get: () => shellApp.get_state()});

    m('get_windows', () => shellApp._windows);
    m('get_n_windows', () => shellApp._windows.length);
    m('get_pids', () => shellApp._windows.reduce((pids, w) => {
        if (w.get_pid() > 0 && !pids.includes(w.get_pid()))
            pids.push(w.get_pid());
        return pids;
    }, []));
    m('is_on_workspace', (_om, workspace) => shellApp._windows.some(w =>
        w.get_workspace() === workspace) ||
        (shellApp.state === Shell.AppState.STARTING &&
         [-1, workspace.index()].includes(shellApp._startingWorkspace)));
    m('request_quit', () => shellApp._windows.filter(w =>
        w.can_close()).forEach(w => w.delete(global.get_current_time())));

    shellApp._setDtdData({
        _getStateByWindows() {
            return this.get_n_windows() ? Shell.AppState.RUNNING : Shell.AppState.STOPPED;
        },

        _updateWindows() {
            throw new GObject.NotImplementedError(`_updateWindows in ${this.constructor.name}`);
        },

        _notifyStateChanged() {
            Shell.AppSystem.get_default().emit('app-state-changed', this);
            this.notify('state');
        },

        _setState(state) {
            const oldState = this.state;
            this._state = state;

            if (this.state !== oldState)
                this._notifyStateChanged();
        },

        _setWindows(windows) {
            const oldState = this.state;
            const oldWindows = this._windows.slice();
            const result = {windowsChanged: false, stateChanged: false};
            this._state = undefined;

            if (windows.length !== oldWindows.length ||
                windows.some((win, index) => win !== oldWindows[index])) {
                this._windows = windows.filter(w => !w.is_override_redirect());
                this.emit('windows-changed');
                result.windowsChanged = true;
            }

            if (this.state !== oldState) {
                this._notifyStateChanged();
                this._checkFocused();
                result.stateChanged = true;
            }

            return result;
        },
    }, {readOnly: false});

    shellApp._sources.add(GLib.idle_add(GLib.DEFAULT_PRIORITY, () => {
        shellApp._updateWindows();
        shellApp._sources.delete(GLib.main_current_source().source_id);
        return GLib.SOURCE_REMOVE;
    }));

    const {windowTracker} = Docking.DockManager;
    shellApp._checkFocused = function () {
        if (this._windows.some(w => w.has_focus())) {
            this.isFocused = true;
            windowTracker.notify('focus-app');
        } else if (this.isFocused) {
            this.isFocused = false;
            windowTracker.notify('focus-app');
        }
    };

    shellApp._checkFocused();
    shellApp._signalConnections.add(global.display, 'notify::focus-window', () =>
        shellApp._checkFocused());

    // Re-implements shell_app_activate_window for generic activation and alt-tab support
    m('activate_window', function (_om, window, timestamp) {
        /* eslint-disable no-invalid-this */
        if (!window)
            [window] = this.get_windows();
        else if (!this._windows.includes(window))
            return;

        const currentWorkspace = global.workspace_manager.get_active_workspace();
        const workspace = window.get_workspace();
        const sameWorkspaceWindows = this.get_windows().filter(w =>
            w.get_workspace() === workspace);
        sameWorkspaceWindows.forEach(w => w.raise());

        if (workspace !== currentWorkspace)
            workspace.activate_with_focus(window, timestamp);
        else
            window.activate(timestamp);
        /* eslint-enable no-invalid-this */
    });

    // Re-implements shell_app_activate_full for generic activation and dash support
    m('activate_full', function (_om, workspace, timestamp) {
        /* eslint-disable no-invalid-this */
        if (!timestamp)
            timestamp = global.get_current_time();

        switch (this.state) {
        case Shell.AppState.STOPPED:
            try {
                this._startingWorkspace = workspace;
                this._setState(Shell.AppState.STARTING);
                this.launch(timestamp, workspace, Shell.AppLaunchGpu.APP_PREF);
            } catch (e) {
                logError(e);
                this._setState(Shell.AppState.STOPPED);
                global.notify_error(_('Failed to launch “%s”').format(
                    this.get_name()), e.message);
            }
            break;
        case Shell.AppState.RUNNING:
            this.activate_window(null, timestamp);
            break;
        }
        /* eslint-enable no-invalid-this */
    });

    m('activate', () => shellApp.activate_full(-1, 0));

    m('compare', (_om, other) => Utils.shellAppCompare(shellApp, other));

    const {destroy: defaultDestroy} = shellApp;
    shellApp.destroy = function () {
        /* eslint-disable no-invalid-this */
        this._dtdData.proxyProperties.forEach(prop => delete this[prop]);
        this._dtdData.destroy();
        this._dtdData = undefined;
        this.appInfo.destroy?.();
        this.destroy = defaultDestroy;
        defaultDestroy?.call(this);
        /* eslint-enable no-invalid-this */
    };

    return shellApp;
}

/**
 * We can't inherit from Shell.App as it's a final type, so let's patch it
 *
 * @param params
 */
function makeLocationApp(params) {
    if (!(params?.appInfo instanceof LocationAppInfo))
        throw new TypeError('Invalid location');

    const {fallbackIconName} = params;
    delete params.fallbackIconName;

    const shellApp = new Shell.App(params);
    wrapWindowsBackedApp(shellApp);

    shellApp._setDtdData({
        location: () => shellApp.appInfo.location,
        isTrash: shellApp.appInfo instanceof TrashAppInfo,
    }, {getter: true, enumerable: true});

    shellApp._mi('toString', defaultToString =>
        '[LocationApp "%s" - %s]'.format(shellApp.get_id(),
            defaultToString.call(shellApp)));

    shellApp._mi('launch', (_om, timestamp, workspace, _gpuPref) =>
        shellApp.appInfo.launch([],
            global.create_app_launch_context(timestamp, workspace)));

    shellApp._mi('launch_action', (_om, actionName, ...args) =>
        shellApp.appInfo.launchAction(actionName, ...args));

    shellApp._mi('create_icon_texture', (_om, iconSize) => new St.Icon({
        iconSize,
        gicon: shellApp.icon,
        fallbackIconName,
    }));

    // FIXME: We need to add a new API to Nautilus to open new windows
    shellApp._mi('can_open_new_window', () => {
        try {
            if (!shellApp.get_n_windows())
                return true;

            const handlerApp = shellApp.appInfo.getHandlerApp();

            if (handlerApp.has_key('SingleMainWindow'))
                return !handlerApp.get_boolean('SingleMainWindow');

            if (handlerApp.has_key('X-GNOME-SingleWindow'))
                return !handlerApp.get_boolean('X-GNOME-SingleWindow');

            if (handlerApp.get_commandline()?.split(' ').includes('--new-window'))
                return true;

            const [window] = shellApp.get_windows();
            if (window && window.get_gtk_window_object_path())
                return window.get_gtk_application_id() === null;

            return true;
        } catch {
            return false;
        }
    });

    shellApp._mi('open_new_window', function (_om, workspace) {
        /* eslint-disable no-invalid-this */
        const context = global.create_app_launch_context(0, workspace);
        if (!this.get_n_windows()) {
            this.appInfo.launch([], context);
            return;
        }
        const appId = this.appInfo.get_id();
        Gio.AppInfo.create_from_commandline(this.appInfo.get_commandline(),
            this.appInfo.get_id(), appId
                ? Gio.AppInfoCreateFlags.SUPPORTS_STARTUP_NOTIFICATION
                : Gio.AppInfoCreateFlags.NONE).launch_uris(
            [this.appInfo.location.get_uri()], context);
        /* eslint-enable no-invalid-this */
    });

    if (shellApp.appInfo instanceof MountableVolumeAppInfo) {
        shellApp._mi('get_busy', function (parentGetBusy) {
            /* eslint-disable no-invalid-this */
            if (this.appInfo.busy)
                return true;
            return parentGetBusy.call(this);
            /* eslint-enable no-invalid-this */
        });
        shellApp._pi('busy', {get: () => shellApp.get_busy()});
        shellApp._signalConnections.add(shellApp.appInfo, 'notify::busy', _ =>
            shellApp.notify('busy'));
    }

    shellApp._mi('get_windows', function () {
        /* eslint-disable no-invalid-this */
        if (this._needsResort)
            this._sortWindows();
        return this._windows;
        /* eslint-enable no-invalid-this */
    });

    const {fm1Client} = Docking.DockManager.getDefault();
    shellApp._setDtdData({
        _needsResort: true,

        _windowsOrderChanged() {
            this._needsResort = true;
            this.emit('windows-changed');
        },

        _sortWindows() {
            this._windows.sort(Utils.shellWindowsCompare);
            this._needsResort = false;
        },

        _updateWindows() {
            if (!fm1Client)
                return;
            const windows = fm1Client.getWindows(this.location?.get_uri()).sort(
                Utils.shellWindowsCompare);
            const {windowsChanged} = this._setWindows(windows);

            if (!windowsChanged)
                return;

            this._signalConnections.removeWithLabel(Labels.LOCATION_WINDOWS);
            windows.forEach(w =>
                this._signalConnections.addWithLabel(Labels.LOCATION_WINDOWS, w,
                    'notify::user-time', () => {
                        if (w !== this._windows[0])
                            this._windowsOrderChanged();
                    }));
        },
    }, {readOnly: false});

    if (fm1Client) {
        shellApp._signalConnections.add(fm1Client, 'windows-changed', () =>
            shellApp._updateWindows());
    }
    shellApp._signalConnections.add(shellApp.appInfo, 'notify::icon', () =>
        shellApp.notify('icon'));
    shellApp._signalConnections.add(global.workspaceManager,
        'workspace-switched', () => shellApp._windowsOrderChanged());

    return shellApp;
}

/**
 *
 */
function getFileManagerApp() {
    return Shell.AppSystem.get_default().lookup_app(FILE_MANAGER_DESKTOP_APP_ID);
}

/**
 *
 */
export function wrapFileManagerApp() {
    const fileManagerApp = getFileManagerApp();
    if (!fileManagerApp)
        return null;

    if (fileManagerApp._dtdData)
        return fileManagerApp;

    const originalGetWindows = fileManagerApp.get_windows;
    wrapWindowsBackedApp(fileManagerApp);

    const {removables, trash} = Docking.DockManager.getDefault();
    fileManagerApp._signalConnections.addWithLabel(Labels.WINDOWS_CHANGED,
        fileManagerApp, 'windows-changed', () => {
            fileManagerApp.stop_emission_by_name('windows-changed');
            // Let's wait for the location app to take control before of us
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                fileManagerApp._sources.delete(id);
                fileManagerApp._updateWindows();
                return GLib.SOURCE_REMOVE;
            });
            fileManagerApp._sources.add(id);
        });

    fileManagerApp._signalConnections.add(global.workspaceManager,
        'workspace-switched', () => {
            fileManagerApp._signalConnections.blockWithLabel(Labels.WINDOWS_CHANGED);
            fileManagerApp.emit('windows-changed');
            fileManagerApp._signalConnections.unblockWithLabel(Labels.WINDOWS_CHANGED);
        });

    if (removables) {
        fileManagerApp._signalConnections.add(removables, 'changed', () =>
            fileManagerApp._updateWindows());
        fileManagerApp._signalConnections.add(removables, 'windows-changed', () =>
            fileManagerApp._updateWindows());
    }

    if (trash?.getApp()) {
        fileManagerApp._signalConnections.add(trash.getApp(), 'windows-changed', () =>
            fileManagerApp._updateWindows());
    }

    fileManagerApp._updateWindows = function () {
        const locationWindows = [];
        getRunningApps().forEach(a => locationWindows.push(...a.get_windows()));
        const windows = originalGetWindows.call(this).filter(w =>
            !locationWindows.includes(w));

        this._signalConnections.blockWithLabel(Labels.WINDOWS_CHANGED);
        this._setWindows(windows);
        this._signalConnections.unblockWithLabel(Labels.WINDOWS_CHANGED);
    };

    fileManagerApp._mi('toString', defaultToString =>
        '[FileManagerApp - %s]'.format(defaultToString.call(fileManagerApp)));

    return fileManagerApp;
}

/**
 *
 */
export function unWrapFileManagerApp() {
    const fileManagerApp = getFileManagerApp();
    if (!fileManagerApp || !fileManagerApp._dtdData)
        return;

    fileManagerApp.destroy();
}

/**
 * This class maintains a Shell.App representing the Trash and keeps it
 * up-to-date as the trash fills and is emptied over time.
 */
export class Trash {
    destroy() {
        this._trashApp?.destroy();
    }

    _ensureApp() {
        if (this._trashApp)
            return;

        this._trashApp = makeLocationApp({
            appInfo: new TrashAppInfo(new Gio.Cancellable()),
            fallbackIconName: FALLBACK_TRASH_ICON,
        });
    }

    getApp() {
        this._ensureApp();
        return this._trashApp;
    }
}

// ── Category Icon ─────────────────────────────────────────────────────────────

/**
 * Erzeugt eine eindeutige ID für eine neue Benutzerkategorie.
 */
export function generateCategoryId() {
    return `cat_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
}

/**
 * Berechnet den Kategorie-Label aus den ersten vier App-Namen (durch Komma getrennt).
 */
export function getCategoryLabel(appIds) {
    const appSystem = Shell.AppSystem.get_default();
    return appIds
        .map(id => appSystem.lookup_app(id))
        .filter(a => a !== null)
        .sort((a, b) => a.get_name().localeCompare(b.get_name()))
        .slice(0, 4)
        .map(a => a.get_name())
        .join(', ');
}

/**
 * 2×2 Composite-Icon Widget das bis zu vier App-Icons verkleinert anzeigt.
 */
const CategoryCompositeIcon = GObject.registerClass(
class CategoryCompositeIcon extends St.Widget {
    constructor(appIds, iconSize) {
        super({layout_manager: new Clutter.BinLayout()});
        this._appIds = appIds ?? [];
        this._iconSize = iconSize ?? 48;
        this._build();
    }

    update(appIds, iconSize) {
        if (appIds !== undefined)
            this._appIds = appIds;
        if (iconSize !== undefined)
            this._iconSize = iconSize;
        this._build();
    }

    _build() {
        this.destroy_all_children();
        const appSystem = Shell.AppSystem.get_default();
        const apps = this._appIds
            .map(id => appSystem.lookup_app(id))
            .filter(a => a !== null)
            .sort((a, b) => a.get_name().localeCompare(b.get_name()))
            .slice(0, 4);

        if (apps.length === 0)
            return;

        const size = this._iconSize;
        this.set_size(size, size);

        if (apps.length === 1) {
            this.add_child(Magnification.createIcon(s => apps[0].create_icon_texture(s), size));
            return;
        }

        const subSize = Math.floor((size - 2) / 2);
        const rows = apps.length <= 2 ? 1 : 2;
        const grid = new St.BoxLayout({vertical: true});
        grid.style = 'spacing: 2px;';

        for (let r = 0; r < rows; r++) {
            const row = new St.BoxLayout({vertical: false});
            row.style = 'spacing: 2px;';
            for (let i = r * 2; i < Math.min(r * 2 + 2, apps.length); i++) {
                const app = apps[i];
                row.add_child(Magnification.createIcon(s => app.create_icon_texture(s), subSize));
            }
            grid.add_child(row);
        }
        this.add_child(grid);
    }
});

/**
 * Ein Icon-Grid-Panel das über dem Dock erscheint,
 * wenn auf das Category Icon geklickt wird.
 * Zeigt Apps aus der Benutzerkategorie (explizite App-Liste), alphabetisch sortiert.
 */
/**
 * The dock item of the given app on the main dock, looked up when it's needed:
 * the items get replaced when the dash redisplays and the docks are rebuilt
 * on monitor changes, so a kept reference may point to a destroyed item.
 *
 * @param {Shell.App} app
 * @returns {Dash.DashItemContainer|null}
 */
function findMainDockItem(app) {
    const dash = Docking.DockManager.getDefault().mainDock?.dash;
    if (!app || !dash?._box)
        return null;
    return dash._box.get_children().find(actor =>
        !actor.animatingOut && actor.child?._delegate?.app === app) ?? null;
}

// Die Panels, die das Dock gerade sichtbar halten: ein schließendes gibt es
// erst frei, wenn kein anderes mehr offen ist
const panelsHoldingDock = new Set();

class CategoryPanel {
    constructor(sourceActor, categoryData, onClose) {
        this._sourceActor = sourceActor;
        this._categoryData = categoryData;
        this._onClose = onClose;

        const mainDock = Docking.DockManager.getDefault().mainDock;
        this._iconSize = mainDock?.dash?.iconSize ?? 48;
        this._position = Utils.getPosition();

        // Äußerster Container – spiegelt #dashtodockContainer wider,
        // damit alle CSS-Selektoren aus _stylesheet.scss greifen.
        this.actor = new St.Widget({
            name: 'dashtodockContainer',
            style_class: Theming.PositionStyleClass[this._position],
            offscreen_redirect: Clutter.OffscreenRedirect.ALWAYS,
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            visible: false,
        });

        // Innerer #dash-Actor – entspricht dem DockDash-Widget
        this._dashActor = new St.Widget({
            name: 'dash',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });

        // dashtodockDashContainer – wie in DockDash
        this._dashContainer = new St.BoxLayout({
            name: 'dashtodockDashContainer',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            vertical: true,
            x_expand: true,
            y_expand: true,
        });

        // dashtodockBoxContainer – wie in DockDash, mit Positions-Klasse
        this._boxContainer = new St.BoxLayout({
            name: 'dashtodockBoxContainer',
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            vertical: true,
        });
        this._boxContainer.add_style_class_name(Theming.PositionStyleClass[this._position]);

        // dash-background – wie in DockDash
        this._background = new St.Widget({
            style_class: 'dash-background',
            x_expand: true,
            y_expand: true,
        });

        const sizerBox = new Clutter.Actor();
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._dashContainer,
            coordinate: Clutter.BindCoordinate.HEIGHT,
        }));
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._dashContainer,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        this._background.add_child(sizerBox);

        this._buildGrid(mainDock);

        this._dashContainer.add_child(this._boxContainer);
        this._dashActor.add_child(this._background);
        this._dashActor.add_child(this._dashContainer);
        this.actor.add_child(this._dashActor);

        Main.uiGroup.add_child(this.actor);

        // The item goes away when the dash redisplays or the dock is rebuilt
        sourceActor.connectObject('destroy', () => {
            this._sourceActor = null;
            this.close();
        }, this.actor);
    }

    _buildGrid(mainDock) {
        const categoryId = this._categoryData?.id;
        const appSystem = Shell.AppSystem.get_default();
        const apps = (this._categoryData?.apps ?? [])
            .map(id => appSystem.lookup_app(id))
            .filter(a => a !== null)
            .sort((a, b) => a.get_name().localeCompare(b.get_name()));

        const appCount = apps.length;
        if (appCount === 0)
            return;

        const columns = Math.ceil(Math.sqrt(appCount));
        const rows = Math.ceil(appCount / columns);
        const dash = mainDock.dash;

        for (let r = 0; r < rows; r++) {
            const rowBox = new St.BoxLayout({
                vertical: false,
                style_class: 'app-grid-row',
            });

            for (let c = 0; c < columns; c++) {
                const index = r * columns + c;
                const app = apps[index];

                if (app) {
                    const item = dash.createPanelItem(app);
                    // Panel-Items sind drag-fähig – kein fakeRelease() mehr.
                    // Drag-begin schließt das Panel (damit der Dock den Drop empfangen kann).
                    if (item.child?._draggable) {
                        item.child._d2dInCategoryId = categoryId;
                        item.child._draggable.connect('drag-begin', () => {
                            // Panel visuell verstecken, aber isOpen=true lassen damit
                            // requiresVisibility=true bleibt und der Dock sichtbar bleibt
                            this.actor.hide();
                            if (this._overlay)
                                this._overlay.hide();
                        });
                        item.child._draggable.connect('drag-end', () => {
                            // Jetzt erst wirklich schließen (gibt requiresVisibility frei)
                            this.actor.show();
                            this.close();
                        });
                    }
                    item.show(false);
                    // CSS-Transitions deaktivieren (verhindert Squish-Effekt beim Öffnen)
                    item.set_style('transition-duration: 0ms;');
                    if (item.child)
                        item.child.set_style('transition-duration: 0ms;');
                    item.child?.connectObject('clicked', () => this.close(), this.actor);
                    rowBox.add_child(item);
                } else {
                    rowBox.add_child(new St.Bin({
                        width: this._iconSize + 16,
                        height: this._iconSize + 16,
                    }));
                }
            }
            this._boxContainer.add_child(rowBox);
        }
    }

    _syncTheme() {
        const mainDock = Docking.DockManager.getDefault().mainDock;
        if (!mainDock)
            return;

        // Stil-Klassen des Dock-Containers auf unseren äußeren Actor übertragen,
        // damit CSS-Selektoren wie .dashtodock, .shrink, .straight-corner greifen.
        const positionClasses = new Set(Theming.PositionStyleClass);
        const dockClasses = (mainDock.style_class ?? '').split(/\s+/).filter(Boolean);

        // Alte gesyncte Klassen entfernen
        if (this._syncedClasses) {
            this._syncedClasses.forEach(c => this.actor.remove_style_class_name(c));
        }
        // Neue Klassen (ohne Positions-Klassen, die wir selbst setzen) übernehmen
        this._syncedClasses = dockClasses.filter(c => !positionClasses.has(c));
        this._syncedClasses.forEach(c => this.actor.add_style_class_name(c));

        // Inline-Style vom Dock-Hintergrund kopieren (enthält Farbe, Transparenz, Border)
        const bgStyle = mainDock.dash._background.get_style();
        this._background.set_style(bgStyle ?? null);
    }

    _setSourceTooltipSuppressed(suppressed) {
        const app = this._sourceActor?.child?._delegate?.app;
        if (app)
            app._d2dPanelOpen = suppressed;

        const label = this._sourceActor?.label;
        if (suppressed && label) {
            label.remove_all_transitions();
            label.opacity = 0;
            label.hide();
        }
    }

    open() {
        this.isOpen = true;

        // Tooltip des Quell-Icons sofort (ohne Fade) weg und unterdrücken,
        // solange das Panel offen ist – sonst blendet er über dem
        // aufpoppenden Panel aus.
        this._setSourceTooltipSuppressed(true);

        // Dock sichtbar halten solange Panel offen ist
        this._dash = Docking.DockManager.getDefault().mainDock?.dash;
        if (this._dash) {
            this._dash.requiresVisibility = true;
            panelsHoldingDock.add(this);
            // Welle stehen lassen solange das Panel offen ist
            this._dash.holdMagnification();
        }

        this._syncTheme();

        // Pivot-Point Richtung Dock, damit das Panel aus dem Icon herauswächst
        switch (this._position) {
        case St.Side.BOTTOM:
            this.actor.set_pivot_point(0.5, 1.0); break;
        case St.Side.TOP:
            this.actor.set_pivot_point(0.5, 0.0); break;
        case St.Side.LEFT:
            this.actor.set_pivot_point(0.0, 0.5); break;
        case St.Side.RIGHT:
            this.actor.set_pivot_point(1.0, 0.5); break;
        default:
            this.actor.set_pivot_point(0.5, 1.0);
        }
        // scale=0 ist CSS-immun: CSS kann opacity überschreiben, aber nicht scale.
        // Bei scale=0 ist der Actor unsichtbar unabhängig von opacity.
        // Off-screen extra-Sicherheit während des ersten Layout-Passes.
        this.actor.set({scale_x: 0, scale_y: 0});
        this.actor.set_position(-10000, -10000);
        this.actor.show();

        // notify::allocation: erster Layout-Pass unseres Actors.
        // Der sizerBox-BindConstraint (background ↔ dashContainer) erzeugt aber
        // zwingend einen ZWEITEN Layout-Pass. Deshalb warten wir danach auf
        // after-paint – erst dann sind alle Layout-Passes abgeschlossen und
        // get_preferred_size() liefert stabile Werte.
        const allocationId = this.actor.connect('notify::allocation', () => {
            this.actor.disconnect(allocationId);
            if (!this.isOpen)
                return;
            this._reposition();

            const paintId = global.stage.connect('after-paint', () => {
                global.stage.disconnect(paintId);
                if (!this.isOpen)
                    return;
                this._reposition();
                // Größe einfrieren: verhindert dass externe Relayouts (Dock-Animation,
                // CSS-Transitions, Shell.Stack-Reallokation) die Panel-Größe nachträglich
                // verändern und den Squish-Effekt erzeugen.
                const [, , w, h] = this.actor.get_preferred_size();
                this.actor.set_size(w, h);
                this.actor.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_EXPO,
                    onComplete: () => this._reposition(),
                });
            });
        });

        // Labels der Dock-Icons über unser Panel heben (z-order Fix)
        Main.uiGroup.get_children().forEach(child => {
            if (child.style_class?.includes('dash-label'))
                Main.uiGroup.set_child_above_sibling(child, this.actor);
        });

        // Panel schließen wenn das Dock ausblendet –
        // Handler mit Verzögerung verbinden damit das initiale Hide
        // direkt nach dem Klick ignoriert wird
        const mainDock = Docking.DockManager.getDefault().mainDock;
        if (mainDock) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                if (!this.isOpen)
                    return GLib.SOURCE_REMOVE;
                this._dockHidingId = mainDock.connect('hiding', () => this.close());
                return GLib.SOURCE_REMOVE;
            });
        }

        // Transparenter Overlay über dem gesamten Bildschirm – fängt alle
        // Klicks außerhalb des Panels ab (gleiche Technik wie PopupMenuManager)
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (!this.isOpen)
                return GLib.SOURCE_REMOVE;

            const monitor = Main.layoutManager.primaryMonitor;
            this._overlay = new Clutter.Actor({
                reactive: true,
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
                opacity: 0,
            });
            this._overlay.connect('button-press-event', (_actor, event) => {
                const [ex, ey] = event.get_coords();
                const [ax, ay] = this.actor.get_transformed_position();
                const aw = this.actor.get_width();
                const ah = this.actor.get_height();
                // Innerhalb des Panels → Event durchlassen
                if (ex >= ax && ex <= ax + aw && ey >= ay && ey <= ay + ah) {
                    this._overlay.reactive = false;
                    return Clutter.EVENT_PROPAGATE;
                }
                this.close();
                return Clutter.EVENT_STOP;
            });
            // Overlay unter dem Panel einfügen
            Main.uiGroup.insert_child_below(this._overlay, this.actor);
            return GLib.SOURCE_REMOVE;
        });
    }

    _reposition() {
        if (!this.actor || !this._sourceActor)
            return;

        let [stageX, stageY] = this._sourceActor.get_transformed_position();
        let iconW = this._sourceActor.get_width();
        let iconH = this._sourceActor.get_height();
        const monitor = Main.layoutManager.findMonitorForActor(this._sourceActor);

        // Vergrößertes Icon (Welle): verschoben und vom Bildschirmrand weg gewachsen
        if (this._sourceActor._magnification) {
            const {shift, growth} = this._sourceActor._magnification;
            switch (this._position) {
            case St.Side.LEFT:
                stageY += shift;
                iconW += growth;
                break;
            case St.Side.RIGHT:
                stageY += shift;
                stageX -= growth;
                break;
            case St.Side.TOP:
                stageX += shift;
                iconH += growth;
                break;
            default:
                stageX += shift;
                stageY -= growth;
            }
        }
        const [, , panelW, panelH] = this.actor.get_preferred_size();

        const gap = 6;
        let panelX, panelY;

        switch (this._position) {
        case St.Side.BOTTOM:
            panelX = Math.round(stageX + (iconW / 2) - (panelW / 2));
            panelY = Math.round(stageY - panelH - gap);
            panelX = Math.max(monitor.x + gap,
                Math.min(panelX, monitor.x + monitor.width - panelW - gap));
            break;
        case St.Side.TOP:
            panelX = Math.round(stageX + (iconW / 2) - (panelW / 2));
            panelY = Math.round(stageY + iconH + gap);
            panelX = Math.max(monitor.x + gap,
                Math.min(panelX, monitor.x + monitor.width - panelW - gap));
            break;
        case St.Side.LEFT:
            panelX = Math.round(stageX + iconW + gap);
            panelY = Math.round(stageY + (iconH / 2) - (panelH / 2));
            panelY = Math.max(monitor.y + gap,
                Math.min(panelY, monitor.y + monitor.height - panelH - gap));
            break;
        case St.Side.RIGHT:
            panelX = Math.round(stageX - panelW - gap);
            panelY = Math.round(stageY + (iconH / 2) - (panelH / 2));
            panelY = Math.max(monitor.y + gap,
                Math.min(panelY, monitor.y + monitor.height - panelH - gap));
            break;
        default:
            panelX = Math.round(stageX + (iconW / 2) - (panelW / 2));
            panelY = Math.round(stageY - panelH - gap);
        }

        this.actor.set_position(panelX, panelY);
    }

    close() {
        if (!this.isOpen)
            return;
        this.isOpen = false;

        this._setSourceTooltipSuppressed(false);

        // Dock und Welle bleiben, bis das Panel in seinem Icon verschwunden
        // ist (destroy() gibt sie frei) – sonst fährt das Dock unter dem
        // schrumpfenden Panel weg

        if (this._dockHidingId) {
            Docking.DockManager.getDefault().mainDock?.disconnect(this._dockHidingId);
            this._dockHidingId = null;
        }
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
        this._onClose?.();
        // Ohne Überschwingen zurück ins Icon, zum Ende hin ausgeblendet
        this.actor?.remove_all_transitions();
        this.actor?.ease({
            scale_x: 0,
            scale_y: 0,
            opacity: 0,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => this.destroy(),
        });
    }

    destroy() {
        if (this._dockHidingId) {
            Docking.DockManager.getDefault().mainDock?.disconnect(this._dockHidingId);
            this._dockHidingId = null;
        }
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
        if (this._dash) {
            // Ein schon neu geöffnetes Panel hält das Dock weiter
            panelsHoldingDock.delete(this);
            if (!panelsHoldingDock.size)
                this._dash.requiresVisibility = false;
            this._dash.releaseMagnification();
            this._dash = null;
        }
        this.actor?.destroy();
        this.actor = null;
    }
}

/**
 * Hält ein Shell.App-Objekt für ein Benutzerkategorie-Icon.
 * config: {id, apps: [appId, ...], position}
 *
 * Das Icon zeigt ein 2×2 Composite aus den ersten vier App-Icons.
 * Der Label setzt sich automatisch aus den Namen der ersten vier Apps zusammen.
 */
export class CategoryIcon {
    constructor(config) {
        this._config = config ?? {id: generateCategoryId(), apps: [], position: -1};
    }

    get position() {
        return this._config.position ?? -1;
    }

    get config() {
        return this._config;
    }

    updateConfig(config) {
        const appsChanged = JSON.stringify(config.apps) !== JSON.stringify(this._config.apps);
        this._config = config;
        if (appsChanged) {
            // Composite-Icon neu rendern
            if (this._baseIcon)
                this._baseIcon._createIconTexture(this._baseIcon.iconSize);
            // App-Label neu setzen
            if (this._app) {
                const newLabel = getCategoryLabel(config.apps);
                this._app.appInfo._name = newLabel;
                // Kategorie-Daten auf dem App-Objekt aktualisieren
                if (this._app._categoryData)
                    this._app._categoryData.apps = [...config.apps];
            }
        }
    }

    destroy() {
        this._panel?.destroy();
        this._panel = null;
        this._baseIcon = null;
        this._app?.destroy();
        this._app = null;
    }

    _ensureApp() {
        if (this._app)
            return;

        const label = getCategoryLabel(this._config.apps);
        const appInfo = new LocationAppInfo({
            name: label || 'Kategorie',
            icon: Gio.ThemedIcon.new('view-grid-symbolic'),
            cancellable: new Gio.Cancellable(),
        });

        this._app = makeLocationApp({
            appInfo,
            fallbackIconName: 'view-grid-symbolic',
        });

        this._app._setDtdData({isCustom: true}, {getter: true, enumerable: true});
        // Kategorie-Daten für Drag&Drop-Handler zugänglich machen
        this._app._setDtdData({
            _categoryData: {id: this._config.id, apps: [...this._config.apps]},
        }, {getter: true, enumerable: true});
        // Rück-Referenz auf das CategoryIcon-Objekt (für Composite-Icon-Rendering)
        this._app._categoryIconInstance = this;

        this._app._mi('can_open_new_window', () => false);
        this._app._mi('open_new_window', () => {});

        // activate() → Panel öffnen/schließen
        this._app._mi('activate', () => this.togglePanel());
    }

    getApp() {
        this._ensureApp();
        return this._app;
    }

    /**
     * Erstellt ein frisches CategoryCompositeIcon (kein Caching,
     * da BaseIcon das vorherige Icon via destroy() entsorgt).
     */
    createCompositeIcon(iconSize) {
        return new CategoryCompositeIcon(this._config.apps, iconSize);
    }

    /**
     * Wird vom AppIcon aufgerufen wenn auf das Icon geklickt wird.
     * Öffnet/schließt das Panel über dem Dock.
     */
    togglePanel() {
        if (this._panel) {
            this._panel.close();
            this._panel = null;
            return;
        }

        const sourceActor = findMainDockItem(this._app);
        if (!sourceActor)
            return;

        this._panel = new CategoryPanel(sourceActor, this._config, () => {
            this._panel = null;
        });
        this._panel.open();
    }
}
// ─────────────────────────────────────────────────────────────────────────────

// ── Search Icon ───────────────────────────────────────────────────────────────

// The modes in which the shell lets the Super key through
const OVERLAY_KEY_ACTION_MODES = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;

// Two Super presses within this time (in ms) show all the apps, as in the
// overview
const DOUBLE_SUPER_TIME = 400;

// Time to turn a page of all the apps, in ms
const APPS_PAGE_TIME = 250;

// Icons of all the apps placed between two frames
const APPS_BUILD_CHUNK = 12;

// Time spent building icons of all the apps ahead at a time, and the pause
// between, in ms: short enough not to hold up a frame
const APPS_PREBUILD_BUDGET = 4;
const APPS_PREBUILD_INTERVAL = 20;

// Time after the start (or a change of the dock's icon size) until the icons
// of all the apps are built ahead, in ms
const APPS_PREBUILD_DELAY = 2000;

// Time for the search panel to follow the height of its content, in ms
const SEARCH_RESIZE_TIME = 200;

// Time the search panel waits before getting smaller, in ms: the results
// of a search come in one after the other
const SEARCH_SHRINK_DELAY = 300;

// A text starting with this is a prompt for an application, not a search
const SEARCH_PROMPT_PREFIX = '/c';

// Width of the search panel and maximum height of its results, in logical
// pixels
const SEARCH_PANEL_WIDTH = 640;
const SEARCH_RESULTS_HEIGHT = 420;

/**
 * The search results of the shell overview: same providers, same widgets.
 * The shell never destroys its own view, so it leaves the handlers on the
 * global objects connected: they must do nothing once our view is gone.
 */
const DockSearchResultsView = GObject.registerClass(
class DockSearchResultsView extends Search.SearchResultsView {
    _init() {
        super._init();
        this.connect('destroy', () => {
            this._d2dDestroyed = true;
            this._clearSearchTimeout();
            this._cancellable.cancel();
        });
    }

    _reloadRemoteProviders() {
        if (!this._d2dDestroyed)
            super._reloadRemoteProviders();
    }

    // The results shown as icons (the apps) get the size of the dock icons
    // instead of the one of the overview
    _ensureProviderDisplay(provider) {
        const isNew = !provider.display;
        super._ensureProviderDisplay(provider);

        const {display} = provider;
        if (!isNew || !(display instanceof Search.GridSearchResults))
            return;

        const addItem = display._addItem;
        display._addItem = item => {
            if (this.iconSize)
                item.icon?.setIconSize?.(this.iconSize);
            addItem.call(display, item);
        };
    }

    // Results of a search still running when the view got destroyed
    _updateResults(...args) {
        if (!this._d2dDestroyed)
            super._updateResults(...args);
    }
});

/**
 * Splits the search text into terms, like the shell search controller does.
 *
 * @param {string} searchString - the text of the search entry
 */
function getTermsForSearchString(searchString) {
    searchString = searchString.trim();
    return searchString === '' ? [] : searchString.split(/\s+/);
}

/**
 * The apps the overview shows, by name, without those hidden from the
 * search panel.
 *
 * @returns {Shell.App[]}
 */
function getAllApps() {
    const appSystem = Shell.AppSystem.get_default();
    const hidden = new Set(Docking.DockManager.settings.searchHiddenApps);
    const seen = new Set();
    return appSystem.get_installed()
        .filter(info => info.should_show() && !hidden.has(info.get_id()))
        .map(info => appSystem.lookup_app(info.get_id()))
        .filter(app => {
            if (!app || seen.has(app))
                return false;
            seen.add(app);
            return true;
        })
        .sort((a, b) => a.get_name().localeCompare(b.get_name()));
}

/**
 * The icons of all the apps for the search panel, kept from one panel to the
 * next: building them is what takes time. They're built ahead, a few at a
 * time while nothing happens, and only placed when the apps are shown.
 */
class AppsItemCache {
    constructor() {
        this._items = new Map();
        // The icons built ahead wait here, on the stage but out of sight: so
        // their style is set and their images are loaded already, instead of
        // popping in one after the other when the panel first shows them
        this._holder = new St.Widget({
            opacity: 0,
            reactive: false,
            x: -10000,
            y: -10000,
        });
        Main.layoutManager.uiGroup.insert_child_at_index(this._holder, 0);
        // Taken down with the stage when the shell quits
        this._holder.connect('destroy', () => (this._holder = null));
        // Installed or removed apps: the next panel shows the new list, the
        // icons of removed apps go
        Shell.AppSystem.get_default().connectObject('installed-changed',
            () => this._prune(), this);
    }

    // The icons are made for one dash at one icon size
    _sync(dash) {
        if (dash === this._dash && dash.iconSize === this._iconSize)
            return;
        this.clear();
        this._dash = dash;
        this._iconSize = dash.iconSize;
    }

    get(dash, app) {
        this._sync(dash);
        let item = this._items.get(app);
        if (!item) {
            item = dash.createPanelItem(app);
            item.connect('destroy', () => {
                item._d2dDestroyed = true;
                if (this._items.get(app) === item)
                    this._items.delete(app);
            });
            this._items.set(app, item);
        }
        return item;
    }

    has(dash, app) {
        return dash === this._dash && dash.iconSize === this._iconSize &&
            this._items.has(app);
    }

    /**
     * Builds the icons not built yet, a couple at a time with pauses, so
     * no frame is held up.
     *
     * @param {object} dash - The dash the icons are made for
     * @param {Shell.App[]} apps - The apps to build the icons of
     */
    prebuild(dash, apps) {
        this.stopPrebuild();
        this._sync(dash);
        const missing = apps.filter(app => !this.has(dash, app));
        if (!missing.length)
            return;
        this._prebuildId = GLib.timeout_add(GLib.PRIORITY_LOW, APPS_PREBUILD_INTERVAL, () => {
            const end = GLib.get_monotonic_time() + APPS_PREBUILD_BUDGET * 1000;
            while (missing.length && GLib.get_monotonic_time() < end) {
                const item = this.get(dash, missing.shift());
                if (!item.get_parent())
                    this._holder?.add_child(item);
            }
            if (missing.length)
                return GLib.SOURCE_CONTINUE;
            this._prebuildId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    stopPrebuild() {
        if (this._prebuildId) {
            GLib.source_remove(this._prebuildId);
            this._prebuildId = 0;
        }
    }

    /**
     * Takes the icons back from a panel going away, to keep them. Those a
     * newer panel took over already stay there.
     *
     * @param {Array} items - The icons the panel shows
     * @param {Clutter.Actor} owner - The panel
     */
    release(items, owner) {
        for (const item of items) {
            if (!item || item._d2dDestroyed || !owner.contains(item))
                continue;
            item.hideLabel?.();
            item.get_parent()?.remove_child(item);
            this._holder?.add_child(item);
        }
    }

    // Removed apps lose their icons. An app whose .desktop file changed may
    // also have a new Shell.App by now: the icon of the old one goes, the
    // others show the icon their app has now.
    _prune() {
        const appSystem = Shell.AppSystem.get_default();
        for (const [app, item] of [...this._items]) {
            if (appSystem.lookup_app(app.get_id()) !== app) {
                this._items.delete(app);
                item.destroy();
            } else {
                AppIcons.refreshIconIfChanged(item.child);
            }
        }
    }

    /**
     * Makes the icons made from an icon file again, once it changed
     *
     * @param {string} path - The path of the icon file
     */
    refreshIconsOfFile(path) {
        for (const item of this._items.values())
            AppIcons.refreshIconIfChanged(item.child, path);
    }

    clear() {
        this.stopPrebuild();
        const items = [...this._items.values()];
        this._items.clear();
        items.forEach(item => item.destroy());
    }

    destroy() {
        this.clear();
        Shell.AppSystem.get_default().disconnectObject(this);
        this._holder?.destroy();
    }
}

/**
 * A panel growing out of the search icon, holding a search entry and (once
 * something is typed) the results of the standard GNOME search.
 */
class SearchPanel extends CategoryPanel {
    constructor(sourceActor, onClose, appsCache) {
        super(sourceActor, null, onClose);
        this._appsCache = appsCache;
        // An app hidden from here, as from the menu of its icon, goes at once
        this._hiddenAppsId = Docking.DockManager.settings.connect(
            'changed::search-hidden-apps', () => this._rebuildAppsView());
    }

    // The application taking prompts, if it is installed
    _getPromptAppInfo() {
        const id = Docking.DockManager.settings.searchPromptApp;
        return id ? Shell.AppSystem.get_default().lookup_app(id)?.get_app_info() ?? null : null;
    }

    /**
     * The prompt in the text of the entry: null unless the text starts with
     * the prompt prefix, on its own or followed by a blank.
     *
     * @param {string} text - the text of the search entry
     */
    _getPrompt(text) {
        if (!text.startsWith(SEARCH_PROMPT_PREFIX))
            return null;
        const rest = text.slice(SEARCH_PROMPT_PREFIX.length);
        if (rest !== '' && !/^\s/.test(rest))
            return null;
        return this._getPromptAppInfo() ? rest.trim() : null;
    }

    // In prompt mode the icon of the entry is the icon of the application
    // getting the prompt
    _setPromptMode(promptMode) {
        if (!!this._promptMode === promptMode)
            return;
        this._promptMode = promptMode;

        const gicon = promptMode ? this._getPromptAppInfo()?.get_icon() ?? null : null;
        this._entry.set_primary_icon(new St.Icon({
            style_class: 'search-entry-icon',
            ...gicon ? {gicon} : {icon_name: 'edit-find-symbolic'},
        }));
    }

    // Launches the application with the prompt, as the dock would launch
    // it: the command of its desktop file plus the prompt option
    _launchPrompt(prompt) {
        const appInfo = this._getPromptAppInfo();
        if (!appInfo)
            return;

        try {
            const [, argv] = GLib.shell_parse_argv(appInfo.get_commandline());
            const args = argv.filter(arg => !/^%[a-zA-Z]$/.test(arg));
            if (prompt)
                args.push(`--prompt=${prompt}`);
            // A % starts a field code in a command line
            const commandline = args.map(arg =>
                GLib.shell_quote(arg).replaceAll('%', '%%')).join(' ');
            const launcher = Gio.AppInfo.create_from_commandline(commandline,
                appInfo.get_name(), Gio.AppInfoCreateFlags.NONE);
            launcher.launch([], global.create_app_launch_context(0, -1));
        } catch (e) {
            logError(e, `Failed to launch ${appInfo.get_id()} with a prompt`);
        }
    }

    // Called by the parent constructor to fill the panel
    _buildGrid() {
        const monitor = Main.layoutManager.findMonitorForActor(this._sourceActor) ??
            Main.layoutManager.primaryMonitor;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const width = Math.min(SEARCH_PANEL_WIDTH,
            Math.floor((monitor.width - 64) / scaleFactor));
        const height = Math.min(SEARCH_RESULTS_HEIGHT,
            Math.floor((monitor.height - 240) / scaleFactor));

        this._content = new St.BoxLayout({
            style_class: 'd2d-search-panel',
            style: `width: ${width}px;`,
            vertical: true,
        });

        this._entry = new St.Entry({
            style_class: 'search-entry d2d-search-entry',
            // Translated by the shell, as in the overview
            hint_text: _('Type to search'),
            track_hover: true,
            can_focus: true,
            x_expand: true,
        });
        this._entry.set_primary_icon(new St.Icon({
            style_class: 'search-entry-icon',
            icon_name: 'edit-find-symbolic',
        }));
        this._clearIcon = new St.Icon({
            style_class: 'search-entry-icon',
            icon_name: 'edit-clear-symbolic',
        });
        this._entry.connect('secondary-icon-clicked', () => this._entry.set_text(''));

        this._results = new DockSearchResultsView();
        this._results.iconSize = this._iconSize;
        // As high as its content, up to a limit: beyond that it scrolls
        this._results.set_style(`max-height: ${height}px;`);
        this._results.hide();
        this._resultsHeight = height;
        this._panelWidth = width;

        this._text = this._entry.clutter_text;
        this._text.connect('text-changed', () => this._onTextChanged());
        this._text.connect('key-press-event', (_actor, event) => this._onKeyPress(event));
        this._text.connect('key-focus-in', () => this._results.highlightDefault(true));

        this._content.add_child(this._entry);
        this._content.add_child(this._results);

        // The content always has its own height; the window around it
        // follows that height smoothly instead of jumping, as when results
        // come in or the apps show up
        this._sizer = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true,
        });
        this._sizer.add_child(this._content);
        this._boxContainer.add_child(this._sizer);
        this._content.connect('notify::allocation', () => this._followContentHeight());

        // The panel follows the height of the results, staying on the icon
        this.actor.connect('notify::allocation', () => {
            if (this.isOpen)
                this._reposition();
        });

        // Escape closes the panel also when a result has the key focus
        this.actor.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });

        // While the panel is modal, the clicks outside of it land here too
        this.actor.connect('button-press-event', (_actor, event) => {
            const [x, y] = event.get_coords();
            const [ok, localX, localY] = this.actor.transform_stage_point(x, y);
            if (ok && localX >= 0 && localX <= this.actor.width &&
                localY >= 0 && localY <= this.actor.height)
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
    }

    _followContentHeight() {
        const height = this._content.height;
        if (!this.isOpen || !this._shown)
            return;

        // Smaller: maybe only for a moment, as between the apps and the
        // results coming in. The panel waits, not to shrink and grow again.
        if (height < this._sizerTarget) {
            if (!this._shrinkId) {
                this._shrinkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_SHRINK_DELAY, () => {
                    this._shrinkId = 0;
                    this._resizeTo(this._content.height);
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        this._stopShrink();
        this._resizeTo(height);
    }

    _resizeTo(height) {
        if (!this.isOpen || height === this._sizerTarget)
            return;
        this._sizerTarget = height;

        // Not animated: the size is followed at once
        if (!St.Settings.get().enable_animations) {
            this._sizer.remove_transition('height');
            this._sizer.set_height(-1);
            return;
        }

        // From the height it has now, also in the middle of a change
        if (!this._sizer.get_transition('height'))
            this._sizer.set_height(this._sizer.height);
        this._sizer.ease({
            height,
            duration: SEARCH_RESIZE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _stopShrink() {
        if (this._shrinkId) {
            GLib.source_remove(this._shrinkId);
            this._shrinkId = 0;
        }
    }

    _onTextChanged() {
        const text = this._entry.get_text();
        const promptMode = this._getPrompt(text) !== null;
        const terms = promptMode ? [] : getTermsForSearchString(text);
        const searching = terms.length > 0;

        this._setPromptMode(promptMode);
        this._results.setTerms(terms);
        this._entry.set_secondary_icon(text !== '' ? this._clearIcon : null);

        this._syncViews();
    }

    // The results while searching; else, in the apps mode, all the apps
    _syncViews() {
        const text = this._entry.get_text();
        const promptMode = this._getPrompt(text) !== null;
        const searching = !promptMode && getTermsForSearchString(text).length > 0;
        const showApps = !!this._appsMode && !searching && !promptMode;

        const changed = this._results.visible !== searching ||
            (this._appsView?.visible ?? false) !== showApps;
        this._results.visible = searching;
        if (this._appsView) {
            this._appsView.visible = showApps;
            this._appsDots.visible = showApps && this._appsPageCount > 1;
        }
        if (changed)
            this._reposition();
    }

    /**
     * Switches to the apps mode: below the entry all the apps are shown,
     * as in the overview after a second Super. Typing searches as before.
     */
    showApps() {
        if (this._appsMode || !this.isOpen)
            return;
        this._appsMode = true;
        this._ensureAppsView();
        this._syncViews();
    }

    _getAllApps() {
        return getAllApps();
    }

    // An icon of all the apps, launched or dragged to the dock from here
    _createAppsItem(dash, app) {
        const item = this._appsCache.get(dash, app);
        item.show(false);
        // No margins: the dock gives its icons some, but not the first and
        // last one, so measured alone an icon would be narrower than in the
        // grid and the last column would reach past the page
        item.set_style('transition-duration: 0ms; margin: 0;');
        // In the rows of a page from the top, also on a page not full
        item.x_expand = false;
        item.y_expand = false;
        const appIcon = item.child;
        if (!appIcon)
            return item;

        // Its menu offers to hide it from here
        appIcon._d2dInAppsPanel = true;
        appIcon.set_style('transition-duration: 0ms;');
        appIcon.connectObject(
            'clicked', () => this.close(),
            // Moving there with the keyboard: its name shown, its page too
            'key-focus-in', () => {
                if (!this.isOpen)
                    return;
                // On another page the name follows once the page is there
                const page = Math.floor(this._appsItems.indexOf(item) / this._appsPerPage);
                if (page === this._appsPage) {
                    item.showLabel();
                    return;
                }
                this._goToAppsPage(page, true, () => {
                    if (appIcon.has_key_focus())
                        item.showLabel();
                });
            },
            'key-focus-out', () => item.hideLabel(),
            this.actor);

        // Dragged to the dock: the panel steps aside meanwhile
        appIcon._draggable?.connectObject(
            'drag-begin', () => {
                this._releaseModal();
                this.actor.hide();
                this._overlay?.hide();
            },
            'drag-end', () => {
                this.actor.show();
                this.close();
            },
            this.actor);

        return item;
    }

    _ensureAppsView() {
        if (this._appsView)
            return;

        const dash = Docking.DockManager.getDefault().mainDock?.dash;
        if (!dash)
            return;

        const apps = this._getAllApps();
        if (!apps.length)
            return;
        // Built a few at a time, see below: not built yet is undefined
        this._appsItems = new Array(apps.length);

        // The pages side by side in a strip, moved along in a window as
        // large as a page
        this._appsView = new St.Widget({
            style_class: 'd2d-search-apps',
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._appsStrip = new St.BoxLayout({vertical: false});
        this._appsView.add_child(this._appsStrip);
        this._content.add_child(this._appsView);

        // As many icons in a page as fit the panel width and the height of
        // the results, measured on the first ones: they all have the size
        // of the dock icons. Every cell gets that size, so no icon reaches
        // into the next page.
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const measureBox = new St.BoxLayout({vertical: false, opacity: 0});
        this._appsStrip.add_child(measureBox);
        let itemWidth = 1, itemHeight = 1;
        const firstItems = apps.slice(0, APPS_BUILD_CHUNK).map(app => {
            const item = this._createAppsItem(dash, app);
            item.get_parent()?.remove_child(item);
            // Kept from an earlier panel, it still has the size of its cell
            item.set_size(-1, -1);
            measureBox.add_child(item);
            const [, , width, height] = item.get_preferred_size();
            itemWidth = Math.max(itemWidth, Math.ceil(width));
            itemHeight = Math.max(itemHeight, Math.ceil(height));
            measureBox.remove_child(item);
            return item;
        });
        measureBox.destroy();
        const columns = Math.max(1, Math.floor((this._panelWidth - 16) * scaleFactor / itemWidth));
        const rows = Math.max(1, Math.floor(this._resultsHeight * scaleFactor / itemHeight));
        this._appsColumns = columns;
        this._appsPerPage = columns * rows;
        this._appsPageWidth = columns * itemWidth;
        this._appsCellSize = [itemWidth, itemHeight];

        // The pages get their final size right away: the panel doesn't
        // change while they fill
        this._appsLayouts = [];
        const pageCount = Math.ceil(apps.length / this._appsPerPage);
        for (let p = 0; p < pageCount; p++) {
            const layout = new Clutter.GridLayout();
            // Nothing of a page shows on the next one
            this._appsStrip.add_child(new St.Widget({
                layout_manager: layout,
                width: this._appsPageWidth,
                height: rows * itemHeight,
                clip_to_allocation: true,
            }));
            this._appsLayouts.push(layout);
        }
        this._appsView.set_size(this._appsPageWidth, rows * itemHeight);

        firstItems.forEach((item, index) => this._placeAppsItem(item, index));

        // The first page, the one seen, is filled at once. The other pages
        // follow between two frames: those built ahead already (usually all
        // of them) in one go, as placing them is quick; icons not built yet
        // a few at a time, building many at once stalls the shell.
        let next = firstItems.length;
        const firstPageEnd = Math.min(this._appsPerPage, apps.length);
        for (; next < firstPageEnd; next++)
            this._placeAppsItem(this._createAppsItem(dash, apps[next]), next);
        if (next < apps.length) {
            this._appsBuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                let built = 0;
                for (; next < apps.length && built < APPS_BUILD_CHUNK; next++) {
                    if (!this._appsCache.has(dash, apps[next]))
                        built++;
                    this._placeAppsItem(this._createAppsItem(dash, apps[next]), next);
                }
                if (next < apps.length)
                    return GLib.SOURCE_CONTINUE;
                this._appsBuildId = 0;
                return GLib.SOURCE_REMOVE;
            });
        }

        // A dot for each page, the current one marked: a click turns there
        this._appsDots = new St.BoxLayout({
            style_class: 'd2d-search-apps-dots',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        if (pageCount > 1) {
            for (let p = 0; p < pageCount; p++) {
                const dot = new St.Button({
                    style_class: 'd2d-search-apps-dot',
                    can_focus: false,
                    toggle_mode: false,
                    child: new St.Widget({style_class: 'd2d-search-apps-dot-mark'}),
                });
                dot.connect('clicked', () => this._goToAppsPage(p));
                this._appsDots.add_child(dot);
            }
        }
        this._content.add_child(this._appsDots);

        this._appsPage = -1;
        this._goToAppsPage(0, false);

        // Wheel and touchpad turn the pages
        this._appsScrollDelta = 0;
        this._appsView.connect('scroll-event', (_actor, event) =>
            this._onAppsScroll(event));

        // The focused icon doesn't pass the keys on: take them before it.
        // Once only: the view is built again when apps are hidden.
        if (this._appsKeysConnected)
            return;
        this._appsKeysConnected = true;
        this.actor.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS ||
                !this._appsView?.visible ||
                !this._appsView.contains(global.stage.get_key_focus()))
                return Clutter.EVENT_PROPAGATE;
            return this._onAppsKeyPress(event);
        });
    }

    _placeAppsItem(item, index) {
        // Possibly still in a panel shrinking away
        item.get_parent()?.remove_child(item);
        this._appsItems[index] = item;
        item.set_size(...this._appsCellSize);
        const i = index % this._appsPerPage;
        this._appsLayouts[Math.floor(index / this._appsPerPage)].attach(item,
            i % this._appsColumns, Math.floor(i / this._appsColumns), 1, 1);

        // Its name over the panel, as for the dock icons
        if (item.label?.get_parent() === Main.uiGroup)
            Main.uiGroup.set_child_above_sibling(item.label, this.actor);
    }

    /**
     * Builds the apps again, as when one is hidden from here: on the page
     * shown before, or the last one if that is gone.
     */
    _rebuildAppsView() {
        if (!this._appsView || !this.isOpen)
            return;
        const page = this._appsPage;
        this._stopAppsBuild();
        this._appsCache.release(this._appsItems, this.actor);
        this._appsItems = null;
        this._appsView.destroy();
        this._appsView = null;
        this._appsStrip = null;
        this._appsDots.destroy();
        this._appsDots = null;

        this._ensureAppsView();
        if (this._appsView && page > 0)
            this._goToAppsPage(page, false);
        this._syncViews();
        this._reposition();
    }

    _stopAppsBuild() {
        if (this._appsBuildId) {
            GLib.source_remove(this._appsBuildId);
            this._appsBuildId = 0;
        }
    }

    get _appsPageCount() {
        return this._appsStrip?.get_n_children() ?? 0;
    }

    _goToAppsPage(page, animate = true, onDone = null) {
        page = Math.max(0, Math.min(page, this._appsPageCount - 1));
        if (page === this._appsPage) {
            onDone?.();
            return;
        }
        this._appsPage = page;

        this._appsDots.get_children().forEach((dot, p) => {
            if (p === page)
                dot.add_style_pseudo_class('checked');
            else
                dot.remove_style_pseudo_class('checked');
        });

        // The focus stays on the page shown
        const focus = global.stage.get_key_focus();
        const focusIndex = this._appsItems.findIndex(item => item?.child === focus);
        if (focusIndex >= 0 && Math.floor(focusIndex / this._appsPerPage) !== page)
            this._focusAppsItem(page * this._appsPerPage);

        this._appsStrip.ease({
            translation_x: -page * this._appsPageWidth,
            duration: animate && St.Settings.get().enable_animations ? APPS_PAGE_TIME : 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => onDone?.(),
        });
    }

    _focusAppsItem(index) {
        this._appsItems[index]?.child?.grab_key_focus();
    }

    _onAppsScroll(event) {
        let delta = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            delta = -1;
            break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            delta = 1;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            // A touchpad: a page for a good push, not for every bit
            const [dx, dy] = event.get_scroll_delta();
            this._appsScrollDelta += Math.abs(dx) > Math.abs(dy) ? dx : dy;
            if (Math.abs(this._appsScrollDelta) < 1.5)
                return Clutter.EVENT_STOP;
            delta = Math.sign(this._appsScrollDelta);
            this._appsScrollDelta = 0;
            break;
        }
        }

        // One page at a time, not while it's still turning
        if (delta && !this._appsStrip.get_transition('translation-x'))
            this._goToAppsPage(this._appsPage + delta);
        return Clutter.EVENT_STOP;
    }

    _onAppsKeyPress(event) {
        const symbol = event.get_key_symbol();
        const focus = global.stage.get_key_focus();
        const index = this._appsItems.findIndex(item => item?.child === focus);
        const count = this._appsItems.length;
        const columns = this._appsColumns;
        const perPage = this._appsPerPage;
        const pageStart = Math.floor(index / perPage) * perPage;
        const rtl = this.actor.get_text_direction() === Clutter.TextDirection.RTL;

        let target = null;
        switch (symbol) {
        case Clutter.KEY_Right:
            target = index + (rtl ? -1 : 1);
            break;
        case Clutter.KEY_Left:
            target = index + (rtl ? 1 : -1);
            break;
        case Clutter.KEY_Tab:
            target = index + 1;
            break;
        case Clutter.KEY_ISO_Left_Tab:
            target = index - 1;
            break;
        case Clutter.KEY_Down:
            // Not past the last row of the page
            if (index + columns < Math.min(pageStart + perPage, count))
                target = index + columns;
            else
                return Clutter.EVENT_STOP;
            break;
        case Clutter.KEY_Up:
            target = index - columns;
            // Up out of the first row goes back to the entry
            if (target < pageStart) {
                this._entry.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            break;
        case Clutter.KEY_Page_Down:
            this._goToAppsPage(this._appsPage + 1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
            this._goToAppsPage(this._appsPage - 1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Home:
            target = 0;
            break;
        case Clutter.KEY_End:
            target = count - 1;
            break;
        }

        if (target !== null) {
            if (target < 0 && symbol === Clutter.KEY_ISO_Left_Tab)
                this._entry.grab_key_focus();
            else if (target >= 0 && target < count)
                this._focusAppsItem(target);
            return Clutter.EVENT_STOP;
        }

        // Typing on an icon searches, as in the overview
        const unicode = Clutter.keysym_to_unicode(symbol);
        if (unicode && !(event.get_state() & (Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK))) {
            const char = String.fromCodePoint(unicode);
            if (char.trim() !== '') {
                this._entry.grab_key_focus();
                this._text.insert_text(char, -1);
                return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _onKeyPress(event) {
        const symbol = event.get_key_symbol();

        if (symbol === Clutter.KEY_Escape) {
            if (this._entry.get_text() === '')
                this.close();
            else
                this._entry.set_text('');
            return Clutter.EVENT_STOP;
        }

        const prompt = this._getPrompt(this._entry.get_text());
        if (prompt !== null) {
            if (symbol !== Clutter.KEY_Return && symbol !== Clutter.KEY_KP_Enter)
                return Clutter.EVENT_PROPAGATE;
            this._launchPrompt(prompt);
            this.close();
            return Clutter.EVENT_STOP;
        }

        if (this._appsView?.visible) {
            if (symbol !== Clutter.KEY_Down && symbol !== Clutter.KEY_Tab)
                return Clutter.EVENT_PROPAGATE;
            this._focusAppsItem(this._appsPage * this._appsPerPage);
            return Clutter.EVENT_STOP;
        }

        if (!this._results.visible)
            return Clutter.EVENT_PROPAGATE;

        const rtl = this._entry.get_text_direction() === Clutter.TextDirection.RTL;
        const arrowNext = rtl ? Clutter.KEY_Left : Clutter.KEY_Right;

        switch (symbol) {
        case Clutter.KEY_Tab:
            this._results.navigateFocus(St.DirectionType.TAB_FORWARD);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_ISO_Left_Tab:
            this._results.navigateFocus(St.DirectionType.TAB_BACKWARD);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down:
            this._results.navigateFocus(St.DirectionType.DOWN);
            return Clutter.EVENT_STOP;
        case arrowNext:
            if (this._text.cursor_position !== -1)
                return Clutter.EVENT_PROPAGATE;
            this._results.navigateFocus(
                rtl ? St.DirectionType.LEFT : St.DirectionType.RIGHT);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this._results.activateDefault();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _syncTheme() {
        super._syncTheme();

        // The dock keeps a margin to the screen edge and pads its icons
        // along the dock: the panel has its own, even padding instead
        const style = this._background.get_style() ?? '';
        this._background.set_style(`${style} margin: 0;`);
        this._dashContainer.set_style('padding: 0;');
    }

    _reposition() {
        if (!this.actor || !this._sourceActor)
            return;

        // The panel grows and shrinks with its results: undo the size the
        // parent class freezes while opening
        this.actor.set_size(-1, -1);
        super._reposition();

        const monitor = Main.layoutManager.findMonitorForActor(this._sourceActor);
        if (!monitor)
            return;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const [, , width, height] = this.actor.get_preferred_size();
        const gap = 6;
        let [x, y] = this.actor.get_position();

        if (this._position === St.Side.LEFT || this._position === St.Side.RIGHT) {
            // With its results the panel is large: along the dock it stays
            // inside the work area, not to cover the top bar
            y = Math.max(workArea.y + gap,
                Math.min(y, workArea.y + workArea.height - height - gap));
        } else {
            // On a horizontal dock the panel starts at the icon and sits
            // right on it, as it is drawn: magnified and moved by the wave.
            // An icon just created (as when the mode changes) has no place
            // yet: the panel then stays at the one of the previous icon.
            const baseIcon = this._sourceActor.child?.icon;
            const icon = baseIcon?.icon ?? baseIcon ?? this._sourceActor;
            const iconBox = [...icon.get_transformed_position(),
                ...icon.get_transformed_size()];
            if (icon.has_allocation() && iconBox.every(Number.isFinite) &&
                iconBox[2] > 0 && iconBox[3] > 0)
                this._iconBox = iconBox;
            if (!this._iconBox)
                return;
            const [iconX, iconY, iconWidth, iconHeight] = this._iconBox;

            // As the last icon of the dock, it ends at the icon instead
            const rtl = this.actor.get_text_direction() === Clutter.TextDirection.RTL;
            const atEnd = Docking.DockManager.settings.searchPosition === 'end';

            x = rtl !== atEnd ? iconX + iconWidth - width : iconX;
            y = this._position === St.Side.TOP
                ? iconY + iconHeight + gap
                : iconY - height - gap;
            x = Math.max(workArea.x + gap,
                Math.min(x, workArea.x + workArea.width - width - gap));
        }
        this.actor.set_position(Math.round(x), Math.round(y));
    }

    open() {
        super.open();

        // Once grown out of the icon, the panel is painted directly: kept
        // offscreen, all of it would be painted twice while its content
        // moves (turning pages, changing its height)
        const grownId = this.actor.connect('transitions-completed', () => {
            this.actor.disconnect(grownId);
            if (!this.isOpen)
                return;
            this._shown = true;
            this._sizerTarget = this._content.height;
            this.actor.offscreen_redirect = Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY;
        });

        // The entry gets the keyboard only while the shell holds a grab
        const grab = Main.pushModal(this.actor, {actionMode: Shell.ActionMode.POPUP});
        if (!(grab.get_seat_state() & Clutter.GrabState.KEYBOARD)) {
            Main.popModal(grab);
            this.close();
            return;
        }
        this._grab = grab;

        // In the popup mode of the grab, the shell lets no Super key through:
        // allow it while the panel is open, so Super closes it again
        Main.wm.allowKeybinding('overlay-key', OVERLAY_KEY_ACTION_MODES |
            Shell.ActionMode.POPUP);

        // The search results leave the overview once activated, via toggle()
        // or hide(): with the panel open that means closing the panel.
        // Not before the click opening the panel is done: the dock icon
        // ends its own activation hiding the overview.
        this._overviewInjectionsId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._overviewInjectionsId = 0;
            this._overviewInjections = ['toggle', 'hide'].map(name => {
                const descriptor = Object.getOwnPropertyDescriptor(Main.overview, name);
                Main.overview[name] = () => this.close();
                return {name, descriptor};
            });
            return GLib.SOURCE_REMOVE;
        });
        this._overviewShowingId = Main.overview.connect('showing', () => this.close());

        this._entry.grab_key_focus();
    }

    _releaseModal() {
        Main.wm.allowKeybinding('overlay-key', OVERLAY_KEY_ACTION_MODES);

        if (this._overviewShowingId) {
            Main.overview.disconnect(this._overviewShowingId);
            this._overviewShowingId = 0;
        }

        if (this._overviewInjectionsId) {
            GLib.source_remove(this._overviewInjectionsId);
            this._overviewInjectionsId = 0;
        }

        this._overviewInjections?.forEach(({name, descriptor}) => {
            if (descriptor)
                Object.defineProperty(Main.overview, name, descriptor);
            else
                delete Main.overview[name];
        });
        this._overviewInjections = null;

        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
    }

    close() {
        if (!this.isOpen)
            return;

        this._stopAppsBuild();
        this._stopShrink();
        this._releaseModal();
        // Shrunk as one image again, as it grew
        this._sizer.remove_transition('height');
        this.actor.offscreen_redirect = Clutter.OffscreenRedirect.ALWAYS;
        super.close();
    }

    destroy() {
        if (this._hiddenAppsId) {
            Docking.DockManager.settings.disconnect(this._hiddenAppsId);
            this._hiddenAppsId = 0;
        }
        this._stopAppsBuild();
        this._stopShrink();
        this._releaseModal();
        // The icons are kept for the next panel
        if (this._appsItems)
            this._appsCache.release(this._appsItems, this.actor);
        super.destroy();
    }
}

/**
 * Keeps the Shell.App of the search icon: activating it opens a panel with
 * a search entry using the standard GNOME search.
 */
export class SearchIcon {
    constructor(settings) {
        this._settings = settings;
        this._iconChangedId = settings.connect('changed::search-icon', () => {
            if (this._app)
                this._app.appInfo.icon = this._createIcon();
        });
        this._takeOverlayKey();

        // The icons of all the apps, built ahead right after the start and
        // again whenever they no longer fit the dock (other dock, icon size)
        this._appsCache = new AppsItemCache();
        const dockManager = Docking.DockManager.getDefault();
        this._docksReadyId = dockManager.connect('docks-ready', () => this._followDash());
        Shell.AppSystem.get_default().connectObject('installed-changed',
            () => this._schedulePrebuild(), this);
        if (Main.layoutManager._startingUp) {
            Main.layoutManager.connectObject('startup-complete',
                () => this._followDash(), this);
        } else {
            this._followDash();
        }
    }

    refreshIconsOfFile(path) {
        this._appsCache.refreshIconsOfFile(path);
    }

    _followDash() {
        const dash = Docking.DockManager.getDefault().mainDock?.dash;
        if (dash !== this._prebuildDash) {
            this._prebuildDash?.disconnectObject(this);
            this._prebuildDash = dash;
            dash?.connectObject(
                'icon-size-changed', () => this._schedulePrebuild(),
                'destroy', () => (this._prebuildDash = null),
                this);
        }
        this._schedulePrebuild();
    }

    _schedulePrebuild() {
        if (Main.layoutManager._startingUp)
            return;
        if (this._prebuildId)
            GLib.source_remove(this._prebuildId);
        this._prebuildId = GLib.timeout_add(GLib.PRIORITY_LOW, APPS_PREBUILD_DELAY, () => {
            this._prebuildId = 0;
            this._prebuildApps();
            return GLib.SOURCE_REMOVE;
        });
    }

    _prebuildApps() {
        const dash = Docking.DockManager.getDefault().mainDock?.dash;
        if (dash)
            this._appsCache.prebuild(dash, getAllApps());
    }

    // The Super key opens the search panel instead of the overview: the
    // shell's own handler is blocked while the search icon exists.
    _takeOverlayKey() {
        this._a11ySettings = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.keyboard'});
        // The first handler is the shell's (the overview controls)
        this._shellOverlayKeyId = GObject.signal_handler_find(
            global.display, {signalId: 'overlay-key'}) || 0;
        if (this._shellOverlayKeyId)
            GObject.signal_handler_block(global.display, this._shellOverlayKeyId);
        this._overlayKeyId = global.display.connect('overlay-key',
            () => this._onOverlayKey());
    }

    _releaseOverlayKey() {
        if (this._overlayKeyId) {
            global.display.disconnect(this._overlayKeyId);
            this._overlayKeyId = 0;
        }
        if (this._shellOverlayKeyId) {
            if (GObject.signal_handler_is_connected(global.display, this._shellOverlayKeyId))
                GObject.signal_handler_unblock(global.display, this._shellOverlayKeyId);
            this._shellOverlayKeyId = 0;
        }
        this._a11ySettings = null;
    }

    _onOverlayKey() {
        // As the shell: with sticky keys, Super is a modifier only
        if (this._a11ySettings.get_boolean('stickykeys-enable'))
            return;

        // In the overview, Super closes it as usual
        if (Main.overview.visible) {
            Main.overview.toggle();
            return;
        }

        // A second Super right after the first shows all the apps
        const time = GLib.get_monotonic_time() / 1000;
        const isDouble = time - (this._lastOverlayKeyTime ?? 0) < DOUBLE_SUPER_TIME;
        this._lastOverlayKeyTime = time;
        if (isDouble && (this._panel || this._pendingOpen)) {
            // A third one closes the panel again
            this._lastOverlayKeyTime = 0;
            if (this._pendingOpen)
                this._pendingOpen.apps = true;
            else
                this._panel.showApps();
            return;
        }

        this._togglePanelFromKeyboard();
    }

    /**
     * Opens the panel from the keyboard. The panel sits on the icon, so the
     * icon is first brought to how it is with the pointer on it: a hidden
     * dock is shown and the icon is magnified.
     */
    _togglePanelFromKeyboard() {
        if (this._panel) {
            this.togglePanel();
            return;
        }
        if (this._pendingOpen) {
            this._cancelPendingOpen(true);
            return;
        }

        const dock = Docking.DockManager.getDefault().mainDock;
        const item = findMainDockItem(this._app);
        if (!dock || !item)
            return;

        const {dash} = dock;
        const pending = {dock, shown: false, magnified: false, stateId: 0, timeoutId: 0};
        this._pendingOpen = pending;

        // Keep the dock and the magnified icon until the panel holds them
        dash.requiresVisibility = true;
        dash.holdMagnification();

        const tryOpen = () => {
            if (this._pendingOpen !== pending || !pending.shown || !pending.magnified)
                return;
            this.togglePanel();
            if (pending.apps)
                this._panel?.showApps();
            this._cancelPendingOpen(true);
        };

        pending.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            pending.timeoutId = 0;
            if (this._pendingOpen === pending)
                this._cancelPendingOpen(true);
            return GLib.SOURCE_REMOVE;
        });

        if (dock.dockState === Docking.State.SHOWN) {
            pending.shown = true;
        } else {
            pending.stateId = dock.connect('notify::dock-state', () => {
                if (dock.dockState !== Docking.State.SHOWN)
                    return;
                pending.shown = true;
                tryOpen();
            });
        }

        dash.magnifyItem(item, () => {
            pending.magnified = true;
            tryOpen();
        });
    }

    // Ends a pending opening; the open panel keeps the dock visible and
    // the icon magnified, without it they're given back
    _cancelPendingOpen(releaseDock) {
        const pending = this._pendingOpen;
        if (!pending)
            return;
        this._pendingOpen = null;

        const {dock} = pending;
        if (pending.stateId)
            dock.disconnect(pending.stateId);
        if (pending.timeoutId)
            GLib.source_remove(pending.timeoutId);

        dock.dash.releaseMagnification();
        if (releaseDock && !this._panel)
            dock.dash.requiresVisibility = false;
    }

    // The icon chosen in the settings, else the first standard search icon
    // the theme has
    _createIcon() {
        const names = ['gnome-search-tool', 'system-search', 'edit-find',
            FALLBACK_SEARCH_ICON];
        const name = this._settings.get_string('search-icon').trim();
        if (name)
            names.unshift(name);
        return Gio.ThemedIcon.new_from_names(names);
    }

    destroy() {
        this._releaseOverlayKey();
        this._cancelPendingOpen(true);
        if (this._prebuildId) {
            GLib.source_remove(this._prebuildId);
            this._prebuildId = 0;
        }
        if (this._docksReadyId) {
            Docking.DockManager.getDefault()?.disconnect(this._docksReadyId);
            this._docksReadyId = 0;
        }
        Shell.AppSystem.get_default().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._prebuildDash?.disconnectObject(this);
        this._prebuildDash = null;
        if (this._iconChangedId) {
            this._settings.disconnect(this._iconChangedId);
            this._iconChangedId = 0;
        }
        this._panel?.destroy();
        this._panel = null;
        this._appsCache.destroy();
        this._app?.destroy();
        this._app = null;
    }

    _ensureApp() {
        if (this._app)
            return;

        const appInfo = new LocationAppInfo({
            name: __('Search'),
            icon: this._createIcon(),
            cancellable: new Gio.Cancellable(),
        });

        this._app = makeLocationApp({
            appInfo,
            fallbackIconName: FALLBACK_SEARCH_ICON,
        });

        this._app._setDtdData({isSearch: true}, {getter: true, enumerable: true});
        this._app._mi('can_open_new_window', () => false);
        this._app._mi('open_new_window', () => {});
        this._app._mi('activate', () => this._onActivate());
    }

    getApp() {
        this._ensureApp();
        return this._app;
    }

    /**
     * A click on the icon: opens or closes the panel. With Shift it shows
     * all the apps, as two Super presses do.
     */
    _onActivate() {
        const event = Clutter.get_current_event();
        const showApps = !!((event?.get_state() ?? 0) & Clutter.ModifierType.SHIFT_MASK);
        if (!showApps) {
            this.togglePanel();
            return;
        }

        // In the overview, its own app grid
        if (Main.overview.visible) {
            Main.overview.showApps();
            return;
        }

        this.togglePanel();
        this._panel?.showApps();
    }

    /**
     * Opens or closes the search panel. In the overview there is already
     * a search entry, so that one gets the focus instead.
     */
    togglePanel() {
        if (this._panel) {
            this._panel.close();
            this._panel = null;
            return;
        }

        if (Main.overview.visible) {
            Main.overview.focusSearch();
            return;
        }

        const sourceActor = findMainDockItem(this._app);
        if (!sourceActor)
            return;

        this._panel = new SearchPanel(sourceActor, () => {
            this._panel = null;
        }, this._appsCache);
        this._panel.open();
        this._prebuildApps();
    }
}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * This class maintains Shell.App representations for removable devices
 * plugged into the system, and keeps the list of Apps up-to-date as
 * devices come and go and are mounted and unmounted.
 */
export class Removables {
    static initVolumePromises(object) {
        // TODO: This can be simplified using actual interface type when we
        // can depend on gjs 1.72
        if (!(object instanceof Gio.Volume) || object.constructor.prototype._d2dPromisified)
            return;

        Gio._promisify(object.constructor.prototype, 'mount', 'mount_finish');
        Gio._promisify(object.constructor.prototype, 'eject_with_operation',
            'eject_with_operation_finish');
        object.constructor.prototype._d2dPromisified = true;
    }

    static initMountPromises(object) {
        // TODO: This can be simplified using actual interface type when we
        // can depend on gjs 1.72
        if (!(object instanceof Gio.Mount) || object.constructor.prototype._d2dPromisified)
            return;

        Gio._promisify(object.constructor.prototype, 'eject_with_operation',
            'eject_with_operation_finish');
        Gio._promisify(object.constructor.prototype, 'unmount_with_operation',
            'unmount_with_operation_finish');
        object.constructor.prototype._d2dPromisified = true;
    }

    constructor() {
        this._signalsHandler = new Utils.GlobalSignalsHandler();

        this._monitor = Gio.VolumeMonitor.get();
        this._cancellable = new Gio.Cancellable();

        this._monitor.get_mounts().forEach(m => Removables.initMountPromises(m));
        this._updateVolumes();

        this._signalsHandler.add([
            this._monitor,
            'volume-added',
            (_, volume) => this._onVolumeAdded(volume),
        ], [
            this._monitor,
            'volume-removed',
            (_, volume) => this._onVolumeRemoved(volume),
        ], [
            this._monitor,
            'mount-added',
            (_, mount) => this._onMountAdded(mount),
        ], [
            Docking.DockManager.settings,
            'changed::show-mounts-only-mounted',
            () => this._updateVolumes(),
        ], [
            Docking.DockManager.settings,
            'changed::show-mounts-network',
            () => this._updateVolumes(),
        ]);
    }

    destroy() {
        this._volumeApps.forEach(a => a.destroy());
        this._volumeApps = [];
        this._cancellable.cancel();
        this._cancellable = null;
        this._signalsHandler.destroy();
        this._monitor = null;
    }

    _updateVolumes() {
        this._volumeApps?.forEach(a => a.destroy());
        this._volumeApps = [];
        this.emit('changed');

        this._monitor.get_volumes().forEach(v => this._onVolumeAdded(v));
    }

    _onVolumeAdded(volume) {
        Removables.initVolumePromises(volume);

        if (!Docking.DockManager.settings.showMountsNetwork &&
            volume.get_identifier('class') === 'network')
            return;


        const mount = volume.get_mount();
        if (mount) {
            if (mount.is_shadowed())
                return;
            if (!mount.can_eject() && !mount.can_unmount())
                return;
        } else {
            if (Docking.DockManager.settings.showMountsOnlyMounted)
                return;
            if (!volume.can_mount() && !volume.can_eject())
                return;
        }

        const appInfo = new MountableVolumeAppInfo(volume,
            new Utils.CancellableChild(this._cancellable));
        const volumeApp = makeLocationApp({
            appInfo,
            fallbackIconName: FALLBACK_REMOVABLE_MEDIA_ICON,
        });

        volumeApp._signalConnections.add(volumeApp, 'windows-changed',
            () => this.emit('windows-changed', volumeApp));

        if (Docking.DockManager.settings.showMountsOnlyMounted) {
            volumeApp._signalConnections.add(appInfo, 'notify::mount',
                () => !appInfo.mount && this._onVolumeRemoved(appInfo.volume));
        }

        this._volumeApps.push(volumeApp);
        this.emit('changed');
    }

    _onVolumeRemoved(volume) {
        const volumeIndex = this._volumeApps.findIndex(({appInfo}) =>
            appInfo.volume === volume);
        if (volumeIndex !== -1) {
            const [volumeApp] = this._volumeApps.splice(volumeIndex, 1);
            // We don't care about cancelling the ongoing operations from now on.
            volumeApp.appInfo.cancellable = null;
            volumeApp.destroy();
            this.emit('changed');
        }
    }

    _onMountAdded(mount) {
        Removables.initMountPromises(mount);

        if (!Docking.DockManager.settings.showMountsOnlyMounted)
            return;

        if (!this._volumeApps.find(({appInfo}) => appInfo.mount === mount)) {
            // In some Gio.Mount implementations the volume may be set after
            // mount is emitted, so we could just ignore it as we'll get it
            // later via volume-added
            const volume = mount.get_volume();
            if (volume)
                this._onVolumeAdded(volume);
        }
    }

    getApps() {
        return this._volumeApps;
    }
}
Signals.addSignalMethods(Removables.prototype);

/**
 *
 */
function getApps() {
    const dockManager = Docking.DockManager.getDefault();
    const locationApps = [];

    if (dockManager.removables)
        locationApps.push(...dockManager.removables.getApps());

    if (dockManager.trash)
        locationApps.push(dockManager.trash.getApp());

    return locationApps;
}

/**
 *
 */
export function getRunningApps() {
    return getApps().filter(a => a.state === Shell.AppState.RUNNING);
}

/**
 *
 */
export function getStartingApps() {
    return getApps().filter(a => a.state === Shell.AppState.STARTING);
}
