'use strict';

// New KEV entries whose vendor also made a device on this network (P3-202).
//
// Only the company is known, never the model or the firmware, so a match is
// "a device from the same company is here; check whether it is affected",
// never "this device is vulnerable". The wording lives with the notifier;
// this module only decides which entries and which devices go together.

const { vendorsMatch } = require('./vendor-match');

// A device not seen for this long is not "on the network" any more.
const DEVICE_RECENT_MS = 30 * 24 * 60 * 60 * 1000;
// An entry CISA added longer ago than this is not news, even when this Hub
// only now sees it (it was offline for a month, say). Those are recorded as
// known without a notification.
const ENTRY_RECENT_DAYS = 30;
const MAX_DEVICES_PER_ENTRY = 10;

function addedRecently(dateAdded, now) {
  const at = Date.parse(`${dateAdded}T00:00:00Z`);
  if (!Number.isFinite(at)) return false;
  return now - at <= ENTRY_RECENT_DAYS * 24 * 60 * 60 * 1000;
}

function deviceLabel(device) {
  return device.dnsName || device.mdnsName || device.netbiosName || device.ip;
}

/**
 * @param {Array<object>} entries  KEV rows new to this Hub
 * @param {Array<object>} devices  rows from devices.getAll()
 * @returns {Array<{ entry, devices: Array<{ ip, mac, vendor, label }> }>}
 */
function matchNewEntries(entries, devices, { now = Date.now() } = {}) {
  const present = (devices || []).filter(device =>
    device && device.vendor && !device.archivedAt
    && Number(device.lastSeen) >= now - DEVICE_RECENT_MS);
  const matches = [];
  for (const entry of entries || []) {
    if (!addedRecently(entry.dateAdded, now)) continue;
    const same = present.filter(device => vendorsMatch(entry.vendorProject, device.vendor));
    if (!same.length) continue;
    matches.push({
      entry,
      devices: same.slice(0, MAX_DEVICES_PER_ENTRY).map(device => ({
        ip: device.ip,
        mac: device.mac || null,
        vendor: device.vendor,
        label: deviceLabel(device),
      })),
      moreDevices: Math.max(0, same.length - MAX_DEVICES_PER_ENTRY),
    });
  }
  return matches;
}

module.exports = { matchNewEntries, deviceLabel, DEVICE_RECENT_MS, ENTRY_RECENT_DAYS };
