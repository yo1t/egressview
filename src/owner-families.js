'use strict';

// The registries name one company in many ways: "Amazon.com, Inc.", "Amazon
// Data Services Mexico", "AWS-TPE". Counting how many devices use an owner
// needs them to be one owner; otherwise a region nobody happened to use reads
// as a company nobody uses (P3-195: on the production Hub, 2 of the 4
// destinations listed in 14 days were Amazon's own speakers and tablets
// reaching its data centre in Mexico).
//
// Only companies nearly every home reaches under their main name already, so
// joining the rest of their names hides nothing new in kind. Left apart on
// purpose:
//   - companies known for renting small servers to anyone (OVH, Linode,
//     DigitalOcean, Alibaba, Tencent): a rarely used part of those is what the
//     list is for;
//   - home and customer lines under a similar name, such as Google Fiber.
//
// The names below are the ones found on the production Hub (2026-12-29). A
// name that is not recognised stands for itself.

const FAMILIES = [
  ['Amazon', /^(amazon\.com\b|amazon (technologies|data services|corporate services|ec2)\b|amazon-(ap-resources|ec2)-|a100 row (gmbh|inc)\b|aws asia pacific\b|aws-[a-z]{3}$)/i],
  ['Google', /^(google (llc|international|asia pacific|cloud|argentina)\b|mnt-goog-prod$)/i],
  ['Microsoft', /^(microsoft (corporation|corp|limited|singapore)\b|microsoft-maint$)/i],
  ['Akamai', /^(akamai (technologies|international)\b|akam1-ripe-mnt$)/i],
  ['Cloudflare', /^(cloudflare, inc|mnt-cloudflare$|cloudflare_[\d_]+$)/i],
  ['Oracle', /^oracle (corporation|public cloud|svenska)\b/i],
  ['Fastly', /^fastly(, inc\.?)?$/i],
  ['Apple', /^apple (inc|south asia|distribution international)\b/i],
  ['Meta', /^(meta platforms\b|facebook, inc)/i],
];

/** One name for one company, or the registry's own name. */
function ownerFamily(org) {
  const name = String(org || '').trim();
  if (!name) return null;
  const family = FAMILIES.find(([, pattern]) => pattern.test(name));
  return family ? family[0] : name;
}

module.exports = { ownerFamily };
