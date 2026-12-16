'use strict';

// Matching a company name from CISA's KEV catalogue ("Synology") to the
// company the IEEE registered a device's network card to ("Synology
// Incorporated") (P3-202).
//
// The two lists spell the same company differently, so both sides are
// reduced to a canonical key: lower case, punctuation folded, corporate
// suffixes dropped, then a short alias table for names that differ beyond
// that ("ASUSTek Computer" is "ASUS" in KEV).
//
// **A component maker says nothing about the product.** Much of the hardware
// on a home network carries a Wi-Fi module from Espressif, Murata or
// Realtek, and the address is registered to the module's maker, not to the
// company whose firmware runs on the device. A KEV entry for "Realtek" (its
// SDK, shipped inside many routers) matched to a smart plug with a Realtek
// module would be a guess presented as a finding, so those names never match.

const SUFFIX_WORDS = new Set([
  'inc', 'incorporated', 'incorporation', 'corp', 'corporation', 'corporate', 'co', 'company',
  'ltd', 'limited', 'llc', 'lp', 'plc', 'gmbh', 'ag', 'bv', 'b v', 'sa', 'sas', 'spa', 'srl', 'ab', 'oy', 'as', 'kk',
  'pte', 'pty', 'technologies', 'technology', 'systems', 'computer', 'international',
  'electronics', 'electric', 'group', 'holdings', 'the',
]);

// Canonical key on the left, every spelling that should reach it on the right.
const ALIASES = {
  asus: ['asustek', 'asustek computer'],
  'tp-link': ['tp link', 'tplink'],
  'd-link': ['d link', 'dlink'],
  hp: ['hewlett packard', 'hewlett-packard', 'hewlett packard hp', 'hp inc'],
  hpe: ['hewlett packard enterprise', 'hewlett packard enterprise hpe', 'hp enterprise'],
  'western digital': ['wd'],
  hikvision: ['hangzhou hikvision digital', 'hangzhou hikvision digital technology'],
  dahua: ['zhejiang dahua', 'zhejiang dahua technology'],
  ubiquiti: ['ubiquiti networks', 'ubiquiti inc'],
  'palo alto networks': ['palo alto'],
  zyxel: ['zyxel communications', 'zyxel communication'],
  mikrotik: ['mikrotikls', 'routerboard com', 'routerboard'],
  synology: ['synology incorporated'],
};

// Registered to the maker of a network module or chip, not of the product.
const COMPONENT_MAKERS = new Set([
  'espressif', 'murata manufacturing', 'murata', 'realtek semiconductor', 'realtek', 'intel',
  'azurewave', 'universal global scientific industrial', 'cloud network', 'hon hai precision',
  'foxconn', 'liteon', 'lite-on', 'qualcomm', 'broadcom', 'mediatek', 'texas instruments',
  'silicon laboratories', 'nordic semiconductor', 'lg innotek', 'winstars', 'shenzhen bilian',
  'tuya smart', 'quectel wireless solutions', 'sercomm', 'gemtek', 'wistron neweb',
]);

const aliasIndex = new Map();
for (const [canonical, spellings] of Object.entries(ALIASES)) {
  aliasIndex.set(canonical, canonical);
  for (const spelling of spellings) aliasIndex.set(spelling, canonical);
}

function fold(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[(),.]/g, ' ')
    .replace(/[^a-z0-9&+\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripSuffixes(folded) {
  const words = folded.split(' ').filter(Boolean);
  while (words.length > 1 && SUFFIX_WORDS.has(words[words.length - 1])) words.pop();
  while (words.length > 1 && SUFFIX_WORDS.has(words[0])) words.shift();
  return words.join(' ');
}

/**
 * The canonical company key for a name from either list, or null when there
 * is no usable name.
 */
function canonicalVendor(name) {
  const folded = fold(name);
  if (!folded) return null;
  if (aliasIndex.has(folded)) return aliasIndex.get(folded);
  // A parenthesis in an OUI name is a division or a former name ("LG
  // Electronics (Mobile Communications)"); the company is what precedes it.
  const plain = fold(String(name || '').replace(/\([^)]*\)/g, ' ')) || folded;
  if (aliasIndex.has(plain)) return aliasIndex.get(plain);
  const stripped = stripSuffixes(plain);
  if (!stripped) return null;
  if (aliasIndex.has(stripped)) return aliasIndex.get(stripped);
  return stripped;
}

/** Whether a device's registered vendor is a module or chip maker. */
function isComponentMaker(name) {
  const key = canonicalVendor(name);
  if (!key) return false;
  if (COMPONENT_MAKERS.has(key)) return true;
  // "Realtek Semiconductor Corp." strips to "realtek semiconductor"; the first
  // word alone is enough for these names.
  return COMPONENT_MAKERS.has(key.split(' ')[0]);
}

/**
 * Whether a KEV vendor names the same company as a device's registered
 * vendor. Never true for a component maker.
 */
function vendorsMatch(kevVendor, deviceVendor) {
  if (isComponentMaker(deviceVendor)) return false;
  const a = canonicalVendor(kevVendor);
  const b = canonicalVendor(deviceVendor);
  if (!a || !b) return false;
  if (a === b) return true;
  // "Cisco Systems, Inc" strips to "cisco", but "Samsung Electronics Co.,Ltd"
  // can leave a second word the other list never has. The first word decides
  // only when it is long enough not to be generic.
  const firstA = a.split(' ')[0];
  const firstB = b.split(' ')[0];
  return firstA === firstB && firstA.length >= 4 && (a === firstA || b === firstB);
}

module.exports = { canonicalVendor, isComponentMaker, vendorsMatch };
