'use strict';

// What to call a device found in connection records (P3-216).

/** The names the device list holds; connection rows often carry none. */
function namesOf(devices, { mac, ip, name }) {
  const byMac = devices?.getByMac?.(mac) || [];
  const row = byMac.find(device => device.ip === ip) || byMac.find(device => device.archivedAt == null) || byMac[0] || null;
  const strip = value => (value ? value.replace(/\.local$/, '') : null);
  return {
    name: name || strip(row?.mdnsName) || strip(row?.dnsName) || row?.netbiosName || null,
    vendor: row?.vendor || null,
  };
}

module.exports = { namesOf };
