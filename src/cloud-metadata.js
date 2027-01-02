'use strict';

// A device asking for a cloud server's own credentials.
//
// These addresses answer only inside a cloud server or container, and hand out
// its temporary credentials: that is what an attacker who got a foothold asks
// for first (ATT&CK T1552.005). On a LAN an AWS tool does the same by itself
// when it finds no other credentials, so one is worth a look, not an alarm.
//
// Until December 2026 the only thing that reported them was URLhaus, which
// lists http://169.254.169.254/... as a malware address. The Hub then said
// "malware distribution" 1,389 times in a week on one network. The address is
// nobody's server, so a feed has nothing to say about it.

const METADATA_ADDRESSES = new Set([
  '169.254.169.254',  // instance metadata: AWS, Azure, Google Cloud, Oracle and others
  '169.254.170.2',    // AWS ECS task credentials
  '169.254.170.23',   // AWS EKS Pod Identity
  'fd00:ec2::254',    // AWS instance metadata over IPv6
  'fd00:ec2::23',     // AWS EKS Pod Identity over IPv6
]);
const METADATA_REPEAT_MS = 24 * 60 * 60 * 1000;
// Slack hears of a device and program once. After this long without a
// connection the next one counts as new again.
const METADATA_FORGET_MS = 30 * 24 * 60 * 60 * 1000;
const UNSPECIFIED_SOURCES = new Set(['', '0.0.0.0', '::']);

function isCloudMetadataAddress(address) {
  return METADATA_ADDRESSES.has(String(address || '').toLowerCase());
}

/** The program's name, or null. An Agent that could not name one sends "pid-123". */
function programName(process) {
  const name = String(process || '').trim();
  return !name || /^pid-\d+$/.test(name) ? null : name;
}

/** Whether a logged row means Slack has been told: by that row, or by one before it. */
function wasTold(row) {
  if (row.slackSent === 1) return true;
  try { return JSON.parse(row.threatTag || 'null')?.repeat === true; } catch { return false; }
}

/**
 * Logs each device and program at most once a day, and tells Slack only the
 * first time, including across a restart. Of the 54 Slack messages between
 * 2026-12-20 and 2027-01-01 on one network, 39 were about a device already
 * reported. A message that was muted, switched off or failed does not count as
 * told. What was told is read back from the log, so with the log switched off a
 * restart forgets it.
 *
 * A router sees the same connection as an Agent but not the program,
 * so a sighting without a name is dropped once the device has been reported.
 */
function createMetadataWatch({ notifier, history, logger, deviceOfAgentHost = () => null, isNewsBesideMute = () => false, now = () => Date.now() }) {
  const last = new Map();
  // The same, told apart by address: used while the device is muted for one of
  // them, so that the muted address does not hide the next until tomorrow.
  const announced = new Map();
  // When each was last seen after Slack was told, by the same two keys.
  const told = new Map();
  const toldByAddress = new Map();
  let restored = false;
  const keyOf = (device, program) => JSON.stringify([device, program || '']);
  const deviceOf = row => row.srcMac || row.src || row.srcDnsName || '';

  // Nothing answers this address on a LAN, so a Mac's report of the attempt
  // often has 0.0.0.0 as its source: the flow never got a local address. Left
  // alone, every Mac would be the same device here and nameless in the log.
  function identify(entry) {
    if (!UNSPECIFIED_SOURCES.has(entry.src || '')) return entry;
    const device = entry.agentHost ? deviceOfAgentHost(entry.agentHost) : null;
    return {
      ...entry,
      src: device?.ip || null,
      srcMac: device?.mac || null,
      srcVendor: device?.vendor || null,
      srcMdnsName: device?.mdnsName || null,
      srcDnsName: device?.dnsName || entry.agentHost || null,
    };
  }

  const fineKeyOf = (device, program, dst) => JSON.stringify([device, program || '', dst]);

  function remember(seenAt, device, program, at) {
    for (const key of [keyOf(device, program), keyOf(device, null)]) {
      if (!(seenAt.get(key) >= at)) seenAt.set(key, at);
    }
  }

  function rememberTold(device, program, dst, at) {
    remember(told, device, program, at);
    toldByAddress.set(fineKeyOf(device, program, dst), at);
  }

  function restore() {
    if (restored) return true;
    const rows = history.getRecentNotifications('cloud_metadata', now() - METADATA_FORGET_MS);
    if (rows == null) return false;
    restored = true;
    for (const row of rows) {
      remember(last, deviceOf(row), row.threatSource, row.detectedAt);
      announced.set(fineKeyOf(deviceOf(row), row.threatSource, row.dst), row.detectedAt);
      if (wasTold(row)) rememberTold(deviceOf(row), row.threatSource, row.dst, row.detectedAt);
    }
    return true;
  }

  async function observe(seen) {
    if (!isCloudMetadataAddress(seen.dst) || !restore()) return false;
    const entry = identify(seen);
    const at = now();
    for (const [seenAt, limit] of [[last, METADATA_REPEAT_MS], [announced, METADATA_REPEAT_MS], [told, METADATA_FORGET_MS], [toldByAddress, METADATA_FORGET_MS]]) {
      for (const [key, time] of seenAt) if (at - time >= limit) seenAt.delete(key);
    }
    const device = deviceOf(entry);
    const program = programName(entry.process);
    const fineKey = fineKeyOf(device, program, entry.dst);
    const key = keyOf(device, program);
    const byAddress = isNewsBesideMute({ ...entry, threat: { source: program } });
    if (byAddress ? announced.has(fineKey) : last.has(key)) return false;
    const repeat = byAddress ? toldByAddress.has(fineKey) : told.has(key);
    remember(last, device, program, at);
    announced.set(fineKey, at);
    logger.warn(`[cloud-metadata] ${entry.src || entry.srcDnsName || '?'} (${program || 'unknown program'}) connected to ${entry.dst}`);
    const sent = await notifier.notifyCloudMetadata({ entry, program, repeat, detectedAt: at });
    if (repeat || sent) rememberTold(device, program, entry.dst, at);
    return true;
  }

  return { observe };
}

module.exports = { METADATA_ADDRESSES, METADATA_REPEAT_MS, METADATA_FORGET_MS, isCloudMetadataAddress, programName, createMetadataWatch };
