'use strict';

/**
 * One spelling for a Cisco release name. IOS XE prints `17.03.04a` where the
 * advisories write `17.3.4a`, and `03.16.05.S` where they write `3.16.5S`.
 * Classic IOS (`15.5(3)M9`) is written the same way in both places.
 */
function normalizeCiscoRelease(version) {
  const value = String(version || '').trim();
  if (value.includes('(')) return value;
  return value
    .replace(/(^|\.)0+(?=\d)/g, '$1')
    .replace(/\.([A-Za-z]+)$/, '$1');
}

module.exports = { normalizeCiscoRelease };
