import { test } from "node:test";
import assert from "node:assert/strict";
import { decideTracking } from "./delivery-tracking.mjs";

/** A first install of a factory that includes the monitor and tracks by default. */
const FIRST = { asked: null, lock: null, lockUnreadable: false, wired: false, hadMonitor: false, bringsMonitor: true, byDefault: true };
const rows = [
  ["a first install wires", {}, "wire", "on"],
  ["a factory that does not track by default wires nothing and leaves no 'off' behind", { byDefault: false }, "keep", "n/a"],
  ["a tracking factory added later wires", { lock: "n/a", hadMonitor: true }, "wire", "on"],
  ["an install without the monitor changes nothing", { lock: "n/a", bringsMonitor: false }, "keep", "n/a"],
  ["an unrelated install leaves tracking on", { lock: "on", wired: true, hadMonitor: true, bringsMonitor: false }, "keep", "on"],
  ["an unrelated install after a manual removal wires nothing", { lock: "on", hadMonitor: true, bringsMonitor: false }, "keep", "on"],
  ["an update refreshes wired hooks", { lock: "on", wired: true, hadMonitor: true }, "wire", "on"],
  ["wired hooks count as on without a lock", { wired: true, hadMonitor: true, byDefault: false }, "wire", "on"],
  ["wired hooks count as on when the lock says n/a", { lock: "n/a", wired: true, hadMonitor: true, byDefault: false }, "wire", "on"],
  ["hooks removed by hand stay removed", { lock: "on", hadMonitor: true }, "keep", "on"],
  ["a fresh clone without the monitor's files is wired again", { lock: "on" }, "wire", "on"],
  ["off stays off", { lock: "off", hadMonitor: true }, "keep", "off"],
  ["hooks wired by hand after off are left alone", { lock: "off", wired: true, hadMonitor: true }, "keep", "off"],
  ["an unreadable lock changes nothing", { lockUnreadable: true, hadMonitor: true }, "keep", null],
  ["an unreadable lock leaves wired hooks", { lockUnreadable: true, wired: true, hadMonitor: true }, "keep", null],
  ["asking for off unwires", { asked: "off", lock: "on", wired: true, hadMonitor: true }, "unwire", "off"],
  ["asking for on wires after off", { asked: "on", lock: "off", hadMonitor: true, bringsMonitor: false }, "wire", "on"],
  ["asking for off works with an unreadable lock", { asked: "off", lockUnreadable: true, wired: true }, "unwire", null],
];
for (const [name, state, action, lock] of rows) test(name, () => {
  const d = decideTracking({ ...FIRST, ...state });
  assert.deepEqual({ action: d.action, lock: d.lock }, { action, lock });
});
