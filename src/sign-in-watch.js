'use strict';

// Tells the operator about a sign-in to this Hub that may not be theirs:
//   password  the password was right, and 10 minutes later two-step sign-in
//             has still not been passed. They did not get in.
//   failures  a sign-in after 3 or more failures from the same address in 24 h.
//   newPlace  a sign-in from a place nobody was signed in from for 30 days.
//             The only one that catches a leaked password used right the first
//             time while two-step sign-in is off.
//
// Probes that were only refused are not told: they come every day, and are
// listed under "Access to this Hub". On the author's Hub, 160 days of the audit
// log hold 0, 0 and 2 of the three.
//
// The API token is not covered: it signs in to nothing.

const logger = require('./logger');
const { networkName } = require('./special-use-address');
const { plainAddress } = require('./hub-access');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Every ordinary two-step sign-in passes through "right password, no code yet".
const WAIT_MS = 10 * MINUTE;
const CHECK_MS = 30_000;
const MIN_FAILURES = 3;
const FAILURES_WITHIN_MS = DAY;
const KNOWN_FOR_MS = 30 * DAY;
// The notice matters more than the country in it.
const LOOKUP_MS = 10_000;

function createSignInWatch({ hubAccess, authAudit, notifier, enrichment, now = Date.now, lookupMs = LOOKUP_MS }) {
  let timer = null;

  async function lookUp(address) {
    let expiry;
    const limit = new Promise(resolve => { expiry = setTimeout(resolve, lookupMs); });
    await Promise.race([
      Promise.allSettled([enrichment.lookupGeoBatch([address]), enrichment.lookupRdapBatch([address])]),
      limit,
    ]);
    clearTimeout(expiry);
    const [geo, rdap] = [enrichment.getGeoCache().get(address), enrichment.getRdapCache().get(address)];
    return { country: geo?.countryCode || rdap?.country || null, org: rdap?.org || null };
  }

  async function tell(finding) {
    const { slack, history } = notifier.getDetectionConfig().hubSignIn;
    if (!slack && !history) return;
    logger.warn(`[sign-in-watch] ${finding.reason}`);
    const network = networkName(finding.address);
    const place = network ? { country: null, org: null } : await lookUp(finding.address);
    await notifier.notifyHubSignIn({ failures: 0, method: 'local', ...finding, ...place, network, proxyUnknown: hubAccess.isBehindUnknownProxy() });
  }

  const report = finding => tell(finding).catch(error => logger.error('[sign-in-watch] notify failed:', error.message));

  function historyOf(clientIp, address) {
    const at = now();
    const found = authAudit.signInHistory({ clientIp, acceptedSince: at - KNOWN_FOR_MS, failuresSince: at - FAILURES_WITHIN_MS });
    const seen = hubAccess.knownPlace(address);
    return { known: seen || Boolean(found?.accepted), failures: found?.failures || 0, first: !found?.anyLogin && !hubAccess.anyKnownPlace() };
  }

  /** The password was right and the code is still to come. Never throws. */
  function passwordAccepted(clientIp) {
    try {
      const address = plainAddress(clientIp);
      if (address) hubAccess.waiting.add(address);
    } catch (error) {
      logger.warn('[sign-in-watch] could not keep a waiting sign-in:', error.message);
    }
  }

  /**
   * Someone signed in. To be called before the sign-in is written to the audit
   * log. Never throws: signing in must work whatever happens here.
   */
  function signedIn(clientIp, method) {
    try {
      const address = plainAddress(clientIp);
      if (!address) return;
      hubAccess.waiting.clear(address);
      const { known, failures, first } = historyOf(clientIp, address);
      const finding = { address, method, known, failures, at: now() };
      if (failures >= MIN_FAILURES) report({ ...finding, reason: 'failures' });
      // The very first sign-in to a new Hub has nothing to be compared with.
      else if (!known && !first && notifier.getDetectionConfig().hubSignIn.newPlace) report({ ...finding, reason: 'newPlace' });
    } catch (error) {
      logger.warn('[sign-in-watch] could not check a sign-in:', error.message);
    }
  }

  function check() {
    try {
      for (const { address, passwordAt } of hubAccess.waiting.takeDue(now() - WAIT_MS)) {
        report({ reason: 'password', address, known: historyOf(address, address).known, at: passwordAt });
      }
    } catch (error) {
      logger.warn('[sign-in-watch] could not check waiting sign-ins:', error.message);
    }
  }

  function start() {
    timer = setInterval(check, CHECK_MS);
    timer.unref();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { passwordAccepted, signedIn, check, start, stop };
}

module.exports = { createSignInWatch, WAIT_MS, MIN_FAILURES };
