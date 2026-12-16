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

import {learnAt, readCurve, target} from './curve.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';
const COLOR_SCHEMA = 'org.gnome.settings-daemon.plugins.color';
// Night Light's hours with "from" equal to "to": gsd-color counts that as the
// whole day. Noon, so its one-hour fade-in (11:00–12:00) falls when rooms are lit.
const ALL_DAY = 12.0;
const SCHEDULE_KEYS = ['night-light-schedule-automatic', 'night-light-schedule-from', 'night-light-schedule-to'];
const TICK_MS = 50;
// The keyboard (and Night Light) come back on below this share of their off level
// (no flicker at the edge).
const KEYBOARD_ON_SHARE = 0.7;
// gsd-power's names for keyboard changes the user made: over D-Bus (the Quick
// Settings slider and toggle, the Settings app) and with the Fn key. Others
// (gsd-power restoring or dimming it) don't count as the user's choice.
const USER_SOURCES = ['set property', 'external'];
// A change in the light counts once it has lasted: 10% brighter for 3 s, or 20%
// darker for 7 s (Android's adaptive brightness waits 4 s and 8 s; Apple's
// patent US9330606 treats changes under ~7 s as passing). So a hand, a shadow or
// someone walking by doesn't move the screen. Near darkness the sensor flickers
// between 0 and 2: a change of less than 3 lux never counts. Compared with the
// light last used, so a slow drift still gets through once it adds up.
const BRIGHTER_SHARE = 0.10;
const DARKER_SHARE = 0.20;
const BRIGHTER_AFTER_MS = 3000;
const DARKER_AFTER_MS = 7000;
const NOISE_LUX = 3;
// After a wake-up the room may have changed: for this long every change counts at
// once and the screen catches up within a fraction of a second (as Apple's fast
// mode after power-up does).
const FAST_AFTER_WAKE_S = 30;
const FAST_TAU_S = 0.1;
// The brightness keys and slider teach the curve: this long after the last
// change, the brightness chosen becomes the curve's at this light level and the
// slider goes back to the middle. Not right after a wake (the eyes are adjusting
// and the reading is new), nor while the sensor is out.
const LEARN_AFTER_MS = 2000;
const NO_LEARNING_AFTER_WAKE_S = 10;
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
        // The slider moved (brightness keys too): its bias changes with it, and once
        // it rests the choice goes into the curve.
        manager.connectObject('user-update', () => {
            if (this._current !== null)
                this._applyTarget(this._shellTarget(this._current));
            this._scheduleLearning();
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
        this._waking = false;
        this._fastUntil = 0;
        this._wokeAt = 0;
        this._pendingTimer = 0;
        this._pendingDir = 0;
        this._pendingLux = null;
        this._learnTimer = 0;
        // Sleep: readings stop counting when it starts and until the sensor is back after it.
        this._sleepSignal = Gio.DBus.system.signal_subscribe('org.freedesktop.login1',
            'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _o, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                this._startHold(sleeping ? 0 : WAKE_HOLD_S);
            });
        this._settings = this.getSettings();
        this._power = new Gio.Settings({schema_id: POWER_SCHEMA});
        this._color = new Gio.Settings({schema_id: COLOR_SCHEMA});
        this._nightDark = null;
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
        // It keeps running on the lock screen (a wake starts there: before, GNOME turned it
        // off there, gsd-power's own curve took over, and unlocking jumped back to this
        // one), but its toggle and settings belong to the unlocked session.
        Main.sessionMode.connectObject('updated', () => this._update(), this);
        this._update();
    }

    disable() {
        if (!this._manager)
            return;
        this._toggle.destroy();
        this._indicator.destroy();
        this._toggle = this._indicator = null;
        this._manager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._unpatchReadback();
        Gio.DBus.system.signal_unsubscribe(this._sleepSignal);
        this._clearHoldTimer();
        this._cancelPending();
        if (this._learnTimer)
            GLib.source_remove(this._learnTimer);
        this._learnTimer = 0;
        this._stop();
        this._cancel.cancel();
        if (this._proxy) {
            if (this._claimed)
                this._proxy.ReleaseLightRemote(() => {});
            this._proxy.disconnectObject(this);
        }
        this._keyboard = null;
        this._nightLightAllDay(false);
        this._power.disconnectObject(this);
        this._settings.disconnectObject(this);
        delete this._manager.autoBrightnessTarget;
        this._applyTarget(this._gsdTarget ?? -1);
        this._manager = this._applyTarget = this._proxy = this._cancel = null;
        this._settings = this._power = this._color = null;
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

    _nightLightOn() {
        return this._settings.get_boolean('night-light') && this._sensor();
    }

    // Hold the light sensor only while the screen, the keyboard or Night Light follows the room.
    _claim() {
        const want = this._sensor() && (this._on() || this._keyboardOn() || this._nightLightOn());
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
        this._waking = seconds > 0;
        this._stop();
        this._clearHoldTimer();
        this._cancelPending();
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
        if (this._waking) {
            this._wokeAt = GLib.get_monotonic_time();
            this._fastUntil = this._wokeAt + FAST_AFTER_WAKE_S * 1e6;
        }
        this._waking = false;
        this._lux = null;
        this._read();
    }

    _fast() {
        return GLib.get_monotonic_time() < this._fastUntil;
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
        const direction = typeof lux === 'number' && this._lux !== null
            ? this._direction(lux, this._lux) : null;
        if (direction === 0) {
            this._cancelPending(); // back where it was (or never far): nothing happened
            return;
        }
        if (direction === null || this._fast()) {
            this._cancelPending();
            this._lux = typeof lux === 'number' ? lux : null;
            this._update();
            return;
        }
        // Brighter or darker: wait to see that it lasts, then take the latest reading.
        this._pendingLux = lux;
        if (this._pendingTimer && this._pendingDir === direction)
            return;
        this._cancelPending();
        this._pendingLux = lux;
        this._pendingDir = direction;
        this._pendingTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            direction > 0 ? BRIGHTER_AFTER_MS : DARKER_AFTER_MS, () => {
                this._pendingTimer = 0;
                this._pendingDir = 0;
                this._lux = this._pendingLux;
                this._update();
                return GLib.SOURCE_REMOVE;
            });
    }

    // 1 brighter, -1 darker, 0 the same light as far as the screen goes.
    _direction(lux, last) {
        if (Math.abs(lux - last) < NOISE_LUX)
            return 0;
        if (lux > last * (1 + BRIGHTER_SHARE))
            return 1;
        if (lux < last * (1 - DARKER_SHARE))
            return -1;
        return 0;
    }

    _cancelPending() {
        if (this._pendingTimer)
            GLib.source_remove(this._pendingTimer);
        this._pendingTimer = 0;
        this._pendingDir = 0;
    }

    _scheduleLearning() {
        if (this._learnTimer)
            GLib.source_remove(this._learnTimer);
        this._learnTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LEARN_AFTER_MS, () => {
            this._learnTimer = 0;
            this._learn();
            return GLib.SOURCE_REMOVE;
        });
    }

    // The brightness the user settled on becomes the curve's at this light level.
    _learn() {
        const scale = this._manager?.globalScale;
        if (Main.sessionMode.isLocked)
            return;
        if (!scale || !this._on() || this._hold || this._lux === null || this._current === null)
            return;
        if (GLib.get_monotonic_time() - this._wokeAt < NO_LEARNING_AFTER_WAKE_S * 1e6)
            return;
        const s = scale.value;
        if (Math.abs(s - 0.5) < 0.01)
            return;
        // What the screen shows now stays; from there it glides to the new curve.
        this._current = this._shown(this._current, s);
        const want = this._shown(this._goal ?? this._current, s);
        this._resetSlider();
        this._settings.set_value('points',
            new GLib.Variant('ad', learnAt(this._lux, want, readCurve(this._settings))));
        this._applyTarget(this._shellTarget(this._current));
    }

    // The slider back to the middle, quietly: no on-screen display, no user-update.
    _resetSlider() {
        const m = this._manager;
        m._inhibitUpdates = true;
        try {
            m.globalScale.value = 0.5;
            for (const scale of m._monitorScales?.values() ?? [])
                scale.syncWithScale(m.globalScale);
        } finally {
            m._inhibitUpdates = false;
        }
        m._saveBrightnesses?.();
    }

    _update() {
        if (!this._manager)
            return;
        this._claim();
        this._toggle?.set({visible: this._sensor() && !Main.sessionMode.isLocked});
        this._updateKeyboard();
        this._updateNightLight();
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
        return Math.clamp(this._shown(auto, s) - s + 0.5, 0, 1);
    }

    // The brightness on screen for an automatic level and a slider position.
    _shown(auto, s) {
        const shifted = auto + s - 0.5;
        const shown = s < 0.5
            ? Math.max(shifted, auto * s / 0.5)
            : Math.min(shifted, auto + (1 - auto) * (s - 0.5) / 0.5);
        return Math.clamp(shown, 0, 1);
    }

    // Glide toward the goal: about 95% of the way in `response` seconds when
    // brightening, three times slower when dimming.
    _step() {
        const response = this._settings.get_double('response');
        const tau = this._fast() ? FAST_TAU_S
            : (this._goal > this._current ? response : 3 * response) / 3;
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

    // Warm colours whenever the room is dark, at any hour: GNOME's Night Light hours
    // are set to the whole day (and put back when this is off), and this turns its
    // switch on when the room goes dark and off when it's lit. Only on a flip, so
    // turning it on or off by hand sticks until then.
    _updateNightLight() {
        if (!this._nightLightOn())
            this._nightLightAllDay(false);
        if (!this._nightLightOn() || this._lux === null || this._hold) {
            if (!this._hold)
                this._nightDark = null;
            return;
        }
        const off = this._settings.get_int('night-light-lux');
        const dark = this._nightDark ? this._lux < off : this._lux < off * KEYBOARD_ON_SHARE;
        if (dark === this._nightDark)
            return;
        this._nightDark = dark;
        this._nightLightAllDay(true);
        if (this._color.get_boolean('night-light-enabled') !== dark)
            this._color.set_boolean('night-light-enabled', dark);
    }

    // The user's hours are saved in this extension's settings, not in memory, so they
    // come back even after GNOME Shell stopped without disabling the extension.
    _nightLightAllDay(on) {
        const saved = this._settings.get_value('night-light-saved-schedule').deepUnpack();
        if (on === (saved[1] >= 0))
            return;
        const c = this._color;
        if (on) {
            this._settings.set_value('night-light-saved-schedule', new GLib.Variant('(bdd)',
                [c.get_boolean(SCHEDULE_KEYS[0]), c.get_double(SCHEDULE_KEYS[1]), c.get_double(SCHEDULE_KEYS[2])]));
            c.set_boolean(SCHEDULE_KEYS[0], false);
            c.set_double(SCHEDULE_KEYS[1], ALL_DAY);
            c.set_double(SCHEDULE_KEYS[2], ALL_DAY);
        } else {
            c.set_boolean(SCHEDULE_KEYS[0], saved[0]);
            c.set_double(SCHEDULE_KEYS[1], saved[1]);
            c.set_double(SCHEDULE_KEYS[2], saved[2]);
            this._settings.reset('night-light-saved-schedule');
        }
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
