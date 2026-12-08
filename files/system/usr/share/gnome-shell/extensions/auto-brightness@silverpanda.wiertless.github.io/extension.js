// Automatic screen brightness that follows the room. GNOME Shell sets the
// screen to (auto target + slider − 0.5); gsd-power computes that target from
// the light sensor but reacts to few changes. While Settings → Power →
// Automatic Screen Brightness is on, this extension computes the target
// instead, on a curve set in its preferences; the brightness slider stays the
// user's "brighter or darker than automatic".

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import GObject from 'gi://GObject';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {readCurve, target} from './curve.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';
const TICK_MS = 50;
// The keyboard comes back on below this share of keyboard-off-lux (no flicker at the edge).
const KEYBOARD_ON_SHARE = 0.7;
// gsd-power's names for keyboard changes the user made: over D-Bus (the Quick
// Settings slider and toggle, the Settings app) and with the Fn key. Others
// (gsd-power restoring or dimming it) don't count as the user's choice.
const USER_SOURCES = ['set property', 'external'];
// Sensor noise: a reading counts only if it differs from the last one used by
// more than ~12% (about the smallest change in light people notice) and by at
// least 3 lux (near darkness the sensor flickers between 0 and 2). Compared with
// the last reading used, so a slow drift still gets through once it adds up.
const NOISE_SHARE = 0.12;
const NOISE_LUX = 3;
// After a wake-up the sensor first reads 0 until silverpanda-als-after-sleep
// reconnects it and restarts iio-sensor-proxy (~6 s). The brightness holds still
// until a reading from the restarted sensor comes in, or this long at most.
const WAKE_HOLD_S = 15;

const SensorProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="net.hadess.SensorProxy">
    <method name="ClaimLight"/>
    <method name="ReleaseLight"/>
    <property name="HasAmbientLight" type="b" access="read"/>
    <property name="LightLevel" type="d" access="read"/>
  </interface>
</node>`);

// gsd-power's keyboard backlight, as the Quick Settings slider uses it.
const KeyboardProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="org.gnome.SettingsDaemon.Power.Keyboard">
    <property name="Brightness" type="i" access="readwrite"/>
    <signal name="BrightnessChanged">
      <arg type="i" name="brightness"/>
      <arg type="s" name="source"/>
    </signal>
  </interface>
</node>`);

// In Quick Settings: GNOME's own Automatic Screen Brightness switch, with the
// keyboard backlight and the settings in its menu.
const AutoBrightnessToggle = GObject.registerClass(
class AutoBrightnessToggle extends QuickMenuToggle {
    constructor(ext) {
        super({
            title: _('Auto Brightness'),
            iconName: 'display-brightness-symbolic',
            toggleMode: true,
        });
        ext._power.bind('ambient-enabled', this, 'checked', Gio.SettingsBindFlags.DEFAULT);
        this.menu.setHeader('display-brightness-symbolic', _('Auto Brightness'),
            _('Follows the light in the room'));
        const keyboard = new PopupMenu.PopupSwitchMenuItem(_('Keyboard Backlight'),
            ext._settings.get_boolean('keyboard'));
        keyboard.connect('toggled', (_item, state) => ext._settings.set_boolean('keyboard', state));
        ext._settings.connectObject('changed::keyboard',
            () => keyboard.setToggleState(ext._settings.get_boolean('keyboard')), this);
        this.menu.addMenuItem(keyboard);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction(_('Settings'), () => ext.openPreferences());
        this.connect('destroy', () => Gio.Settings.unbind(this, 'checked'));
    }
});

export default class AutoBrightness extends Extension {
    enable() {
        const manager = Main.brightnessManager;
        const setter = manager &&
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(manager), 'autoBrightnessTarget')?.set;
        if (!setter) {
            console.warn(`${this.uuid}: this GNOME Shell has no auto brightness target; doing nothing`);
            return;
        }
        this._manager = manager;
        this._applyTarget = v => setter.call(manager, v);
        // The slider moved (brightness keys too): its bias changes with it.
        manager.connectObject('user-update', () => {
            if (this._current !== null)
                this._applyTarget(this._shellTarget(this._current));
        }, this);
        // What gsd-power sends over D-Bus is kept (and put back on disable), not applied.
        this._gsdTarget = manager.autoBrightnessTarget;
        Object.defineProperty(manager, 'autoBrightnessTarget', {
            configurable: true,
            get: () => manager._abTarget,
            set: v => {
                this._gsdTarget = v;
            },
        });

        this._patchReadback();

        this._lux = null;
        this._current = null;
        this._goal = null;
        this._claimed = false;
        this._claimReplied = false;
        this._hold = false;
        this._holdTimer = 0;
        // Sleep: readings stop counting when it starts and until the sensor is back after it.
        this._sleepSignal = Gio.DBus.system.signal_subscribe('org.freedesktop.login1',
            'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _o, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                this._startHold(sleeping ? 0 : WAKE_HOLD_S);
            });
        this._settings = this.getSettings();
        this._power = new Gio.Settings({schema_id: POWER_SCHEMA});
        this._power.connectObject('changed::ambient-enabled', () => this._update(), this);
        this._settings.connectObject('changed', () => this._update(), this);

        this._cancel = new Gio.Cancellable();
        new SensorProxy(Gio.DBus.system, 'net.hadess.SensorProxy', '/net/hadess/SensorProxy',
            (proxy, error) => {
                if (error) {
                    if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`${this.uuid}: no sensor proxy: ${error.message}`);
                    return;
                }
                this._proxy = proxy;
                proxy.connectObject(
                    'g-properties-changed', (_p, changed) => {
                        // The first reading after the restarted proxy took our claim ends a hold.
                        if (this._hold && this._claimReplied && changed.lookup_value('LightLevel', null))
                            this._endHold();
                        else
                            this._read();
                    },
                    // iio-sensor-proxy restarted: its claims are gone, and so is its last reading.
                    'notify::g-name-owner', () => {
                        this._claimed = false;
                        this._claimReplied = false;
                        this._startHold(WAKE_HOLD_S);
                        this._update();
                    }, this);
                this._read();
            }, this._cancel, Gio.DBusProxyFlags.NONE);
        this._kbdDark = null; // unknown until the first reading
        this._kbdSet = null; // what this extension last set
        new KeyboardProxy(Gio.DBus.session, 'org.gnome.SettingsDaemon.Power',
            '/org/gnome/SettingsDaemon/Power', (proxy, error) => {
                if (error)
                    return; // no keyboard backlight control
                this._keyboard = proxy;
                proxy.connectSignal('BrightnessChanged',
                    (_p, _s, [level, source]) => this._keyboardChanged(level, source));
                this._update();
            }, this._cancel, Gio.DBusProxyFlags.NONE);

        this._indicator = new SystemIndicator();
        this._toggle = new AutoBrightnessToggle(this);
        this._indicator.quickSettingsItems.push(this._toggle);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
        this._update();
    }

    disable() {
        if (!this._manager)
            return;
        this._toggle.destroy();
        this._indicator.destroy();
        this._toggle = this._indicator = null;
        this._manager.disconnectObject(this);
        this._unpatchReadback();
        Gio.DBus.system.signal_unsubscribe(this._sleepSignal);
        this._clearHoldTimer();
        this._stop();
        this._cancel.cancel();
        if (this._proxy) {
            if (this._claimed)
                this._proxy.ReleaseLightRemote(() => {});
            this._proxy.disconnectObject(this);
        }
        this._keyboard = null;
        this._power.disconnectObject(this);
        this._settings.disconnectObject(this);
        delete this._manager.autoBrightnessTarget;
        this._applyTarget(this._gsdTarget ?? -1);
        this._manager = this._applyTarget = this._proxy = this._cancel = null;
        this._settings = this._power = null;
    }

    // GNOME Shell copies a backlight level it didn't set itself into the slider. With
    // auto brightness the slider is a bias, not a level: amdgpu reports
    // actual_brightness on another scale than brightness (2819 vs 8299 of 65535), and
    // when the shell reads it back (after a wake, among others) the bias jumped to
    // about the real level, the screen with it, and the next brightness key jumped
    // back the other way. While auto brightness runs, such a read only updates what
    // the shell remembers as set.
    _patchReadback() {
        const scale = this._manager._monitorScales?.values().next().value;
        const proto = scale && Object.getPrototypeOf(scale);
        if (!proto?.syncWithBacklight) {
            console.warn(`${this.uuid}: no monitor brightness scale to guard`);
            return;
        }
        const manager = this._manager;
        const original = proto.syncWithBacklight;
        proto.syncWithBacklight = function () {
            if (manager.autoBrightnessTarget < 0)
                return original.call(this);
            const [backlight] = this._getBacklights();
            if (backlight)
                this._currentBacklightBrightness = backlight.brightness;
            return false;
        };
        this._readback = {proto, original};
    }

    _unpatchReadback() {
        if (this._readback)
            this._readback.proto.syncWithBacklight = this._readback.original;
        this._readback = null;
    }

    _sensor() {
        return Boolean(this._proxy?.g_name_owner && this._proxy.HasAmbientLight);
    }

    _on() {
        return this._power.get_boolean('ambient-enabled') && this._sensor();
    }

    _keyboardOn() {
        return Boolean(this._keyboard) && this._settings.get_boolean('keyboard') && this._sensor();
    }

    // Hold the light sensor only while the screen or the keyboard follows the room.
    _claim() {
        const want = this._sensor() && (this._on() || this._keyboardOn());
        if (!this._proxy || want === this._claimed)
            return;
        this._claimed = want;
        this._claimReplied = false;
        if (want) {
            this._proxy.ClaimLightRemote(() => {
                this._claimReplied = this._claimed;
            });
        } else {
            this._proxy.ReleaseLightRemote(() => {});
        }
    }

    // Hold the brightness where it is and ignore readings; `seconds` 0 holds until
    // the next call (going to sleep), otherwise it ends by itself after that long.
    _startHold(seconds) {
        if (!this._manager)
            return;
        this._hold = true;
        this._stop();
        this._clearHoldTimer();
        if (seconds > 0) {
            this._holdTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
                this._holdTimer = 0;
                this._endHold();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // Take the sensor's current reading as new (not compared with the one before the hold).
    _endHold() {
        this._clearHoldTimer();
        this._hold = false;
        this._lux = null;
        this._read();
    }

    _clearHoldTimer() {
        if (this._holdTimer)
            GLib.source_remove(this._holdTimer);
        this._holdTimer = 0;
    }

    _read() {
        if (this._hold)
            return;
        const lux = this._proxy?.LightLevel;
        if (typeof lux !== 'number') {
            this._lux = null;
        } else if (this._lux === null || this._isChange(lux, this._lux)) {
            this._lux = lux;
        } else {
            return; // noise
        }
        this._update();
    }

    _isChange(lux, last) {
        return Math.abs(lux - last) >= NOISE_LUX &&
            Math.abs(lux - last) > NOISE_SHARE * Math.max(lux, last);
    }

    _update() {
        if (!this._manager)
            return;
        this._claim();
        this._toggle?.set({visible: this._sensor()});
        this._updateKeyboard();
        // Sleep, or the sensor briefly gone (iio-sensor-proxy restarting): stay put,
        // rather than follow a stale reading or hand the screen to gsd-power for a moment.
        if (this._power.get_boolean('ambient-enabled') && this._current !== null &&
            (this._hold || !this._sensor() || this._lux === null)) {
            this._stop();
            return;
        }
        if (!this._on() || this._lux === null) {
            // Off: whatever gsd-power says (-1, "no auto brightness", when it's off too).
            this._stop();
            this._current = null;
            this._applyTarget(this._gsdTarget ?? -1);
            return;
        }
        this._goal = target(this._lux, readCurve(this._settings));
        if (this._current === null) {
            this._current = this._goal;
            this._applyTarget(this._shellTarget(this._current));
        } else if (!this._tick) {
            this._tick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => this._step());
        }
    }

    // GNOME Shell shows clamp(target + slider − 0.5). That shift keeps the
    // reaction to the room as big at any slider position, but with a low
    // automatic level the bottom of the slider all comes out as 0 and the
    // brightness keys seem to do nothing (the top, likewise, in bright light).
    // Scaling instead (slider ends = darkest and brightest) keeps every step
    // visible but shrinks the reaction far from the middle. So: the shift, and
    // the scaling only where the shift would hit 0 or 1 (both rise with the
    // slider, so every key press still shows).
    _shellTarget(auto) {
        const s = this._manager.globalScale?.value ?? 0.5;
        const shifted = auto + s - 0.5;
        const shown = s < 0.5
            ? Math.max(shifted, auto * s / 0.5)
            : Math.min(shifted, auto + (1 - auto) * (s - 0.5) / 0.5);
        return Math.clamp(shown - s + 0.5, 0, 1);
    }

    // Glide toward the goal: about 95% of the way in `response` seconds when
    // brightening, three times slower when dimming.
    _step() {
        const response = this._settings.get_double('response');
        const tau = (this._goal > this._current ? response : 3 * response) / 3;
        this._current += (this._goal - this._current) * (1 - Math.exp(-TICK_MS / 1000 / tau));
        const done = Math.abs(this._goal - this._current) < 0.002;
        if (done)
            this._current = this._goal;
        this._applyTarget(this._shellTarget(this._current));
        if (done)
            this._tick = 0;
        return done ? GLib.SOURCE_REMOVE : GLib.SOURCE_CONTINUE;
    }

    // On in the dark, off in bright light; set only when that flips (or a setting
    // changes), so the Fn key and gsd-power's idle dimming are left alone in between.
    _updateKeyboard() {
        if (!this._keyboardOn() || this._lux === null) {
            this._kbdDark = null;
            return;
        }
        const off = this._settings.get_int('keyboard-off-lux');
        const dark = this._kbdDark === null
            ? this._lux < off
            : this._kbdDark ? this._lux < off : this._lux < off * KEYBOARD_ON_SHARE;
        const level = dark ? this._settings.get_int('keyboard-level') : 0;
        if (dark === this._kbdDark && level === this._kbdSet)
            return;
        this._kbdDark = dark;
        this._kbdSet = level;
        this._keyboard.Brightness = level;
    }

    _keyboardChanged(level, source) {
        if (this._kbdDark === null || level === this._kbdSet)
            return;
        if (USER_SOURCES.includes(source)) {
            // The user's choice: left alone until the room flips; in the dark it's the new level.
            this._kbdSet = level;
            if (this._kbdDark && level > 0)
                this._settings.set_int('keyboard-level', level);
        } else if (level > 0) {
            // gsd-power put back its own level (at login, after idle): ours again.
            // (It turning the light off on idle is left alone.)
            this._keyboard.Brightness = this._kbdSet;
        }
    }

    _stop() {
        if (this._tick)
            GLib.source_remove(this._tick);
        this._tick = 0;
    }
}
