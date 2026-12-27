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
const UNSPECIFIED_SOURCES = new Set(['', '0.0.0.0', '::']);

function isCloudMetadataAddress(address) {
  return METADATA_ADDRESSES.has(String(address || '').toLowerCase());
}

/** The program's name, or null. An Agent that could not name one sends "pid-123". */
function programName(process) {
  const name = String(process || '').trim();
  return !name || /^pid-\d+$/.test(name) ? null : name;
}

/**
 * Reports each device and program at most once a day, including across a
 * restart. A router sees the same connection as an Agent but not the program,
 * so a sighting without a name is dropped once the device has been reported.
 */
function createMetadataWatch({ notifier, history, logger, deviceOfAgentHost = () => null, isNewsBesideMute = () => false, now = () => Date.now() }) {
  const last = new Map();
  // The same, told apart by address: used while the device is muted for one of
  // them, so that the muted address does not hide the next until tomorrow.
  const announced = new Map();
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

  function remember(device, program, at) {
    for (const key of [keyOf(device, program), keyOf(device, null)]) {
      if (!(last.get(key) >= at)) last.set(key, at);
    }
  }

  function restore() {
    if (restored) return true;
    const rows = history.getRecentNotifications('cloud_metadata', now() - METADATA_REPEAT_MS);
    if (rows == null) return false;
    restored = true;
    for (const row of rows) {
      remember(deviceOf(row), row.threatSource, row.detectedAt);
      announced.set(JSON.stringify([deviceOf(row), row.threatSource || '', row.dst]), row.detectedAt);
    }
    return true;
  }

  async function observe(seen) {
    if (!isCloudMetadataAddress(seen.dst) || !restore()) return false;
    const entry = identify(seen);
    const at = now();
    for (const seenAt of [last, announced]) {
      for (const [key, time] of seenAt) if (at - time >= METADATA_REPEAT_MS) seenAt.delete(key);
    }
    const device = deviceOf(entry);
    const program = programName(entry.process);
    const fineKey = JSON.stringify([device, program || '', entry.dst]);
    const repeat = isNewsBesideMute({ ...entry, threat: { source: program } }) ? announced.has(fineKey) : last.has(keyOf(device, program));
    if (repeat) return false;
    remember(device, program, at);
    announced.set(fineKey, at);
    logger.warn(`[cloud-metadata] ${entry.src || entry.srcDnsName || '?'} (${program || 'unknown program'}) connected to ${entry.dst}`);
    await notifier.notifyCloudMetadata({ entry, program, detectedAt: at });
    return true;
  }

  return { observe };
}

module.exports = { METADATA_ADDRESSES, METADATA_REPEAT_MS, isCloudMetadataAddress, programName, createMetadataWatch };
