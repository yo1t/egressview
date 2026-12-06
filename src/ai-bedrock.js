'use strict';

// Amazon Bedrock transport for the AI provider: Converse API generation plus
// optional (fail-open) model/inference-profile discovery. This module isolates
// the AWS SDK so ai-provider.js stays transport-agnostic and unit-testable.
//
// Authentication is delegated entirely to the AWS SDK default credential
// provider chain. This module never reads, stores, logs, or accepts AWS keys —
// only a region and a model/inference-profile id (which may be a foundation
// model id, a geographic cross-region inference profile us./eu./apac./jp./au.,
// a Global profile, or an ARN).

// The AWS SDK ships as a standard dependency. Keep a clear fallback error for
// incomplete production installs instead of surfacing a raw MODULE_NOT_FOUND.
const BEDROCK_NOT_INSTALLED =
  'Amazon Bedrock support is not installed. Run: '
  + 'npm install @aws-sdk/client-bedrock-runtime @aws-sdk/client-bedrock';

function bedrockNotInstalledError() {
  const error = new Error(BEDROCK_NOT_INSTALLED);
  error.code = 'BEDROCK_SDK_MISSING';
  return error;
}

// The SDK's own message, without ARNs or 12-digit account ids, on one line
// and bounded. Empty when there is nothing left worth showing.
function awsReason(err) {
  const raw = typeof err?.message === 'string' ? err.message : '';
  const scrubbed = raw
    .replace(/arn:aws[a-z-]*:[^\s"',)]+/gi, '<arn>')
    .replace(/\b\d{12}\b/g, '<account>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!scrubbed) return '';
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 299)}…` : scrubbed;
}

// Map AWS SDK errors to plain, non-sensitive Error messages. Never surface raw
// SDK metadata (which can include ARNs/account ids) beyond the short reason.
function mapAwsError(err) {
  const name = String(err?.name || '');
  if (err?.name === 'AbortError') return new Error('Bedrock request was cancelled');
  if (/Timeout/i.test(name)) return new Error('Bedrock request timed out');
  if (/CredentialsProviderError|CredentialsError|Credentials/i.test(name)) {
    return new Error('AWS credentials could not be resolved (check SDK credential chain / SSO login)');
  }
  if (/AccessDenied|Forbidden|Unauthorized/i.test(name)) {
    return new Error('Bedrock access denied — verify bedrock:InvokeModel permission for this model/region');
  }
  if (/Throttling|TooManyRequests|LimitExceeded/i.test(name)) {
    return new Error('Bedrock throttled the request — retry later');
  }
  if (/ValidationException|ResourceNotFound|NotFound/i.test(name)) {
    // AWS says which of several things is wrong (on-demand throughput not
    // supported and an inference profile needed, a model Converse does not
    // support, a model not enabled in the account). Without that the user
    // cannot tell what to change, so pass the reason on, scrubbed of ARNs and
    // account ids.
    const detail = awsReason(err);
    const base = 'Bedrock rejected the model or region (unsupported model/inference profile for this region)';
    return new Error(detail ? `${base}: ${detail}` : base);
  }
  return new Error('Bedrock request failed');
}

function extractText(output) {
  const blocks = output?.output?.message?.content || [];
  return blocks.map(block => block?.text).filter(Boolean).join('\n');
}

// Converse's inputTokens can be far below what the model read: one chat showed
// 4 input tokens while CloudWatch counted 10,930 for the same call, with no
// cache activity. Tokens served from or written to a prompt cache are also
// reported apart from inputTokens. Count every part, and trust totalTokens
// when it says more than the parts add up to.
function converseUsage(usage) {
  if (!usage) return undefined;
  const count = value => Math.max(0, Math.floor(Number(value) || 0));
  const outputTokens = count(usage.outputTokens);
  const parts = count(usage.inputTokens) + count(usage.cacheReadInputTokens) + count(usage.cacheWriteInputTokens);
  const totalTokens = count(usage.totalTokens);
  const inputTokens = Math.max(parts, totalTokens - outputTokens);
  return { inputTokens, outputTokens, totalTokens: Math.max(totalTokens, inputTokens + outputTokens) };
}

// True when every model an inference profile routes to is in the given set.
// A profile that names no models is kept (fail-open).
function servesOnly(profile, modelIds) {
  if (!modelIds.size) return false;
  const ids = (profile?.models || [])
    .map(model => String(model?.modelArn || '').split('foundation-model/')[1])
    .filter(Boolean);
  return ids.length > 0 && ids.every(id => modelIds.has(id));
}

function createBedrockTransport({ runtime = null, control = null, requireModule = require } = {}) {
  const runtimeClients = new Map(); // region -> BedrockRuntimeClient

  function loadModule(name) {
    try {
      return requireModule(name);
    } catch (err) {
      if (err && err.code === 'MODULE_NOT_FOUND') throw bedrockNotInstalledError();
      throw err;
    }
  }
  const getRuntime = () => runtime || loadModule('@aws-sdk/client-bedrock-runtime');
  const getControl = () => control || loadModule('@aws-sdk/client-bedrock');

  function runtimeClient(region) {
    const { BedrockRuntimeClient } = getRuntime();
    if (!runtimeClients.has(region)) runtimeClients.set(region, new BedrockRuntimeClient({ region }));
    return runtimeClients.get(region);
  }

  async function converse({ region, modelId, prompt, systemPrompt = '', maxTokens = 8192, maxBytes = 1024 * 1024, guardrail = null, signal, onUsage }) {
    if (!region) throw new Error('AWS region is not configured');
    if (!modelId) throw new Error('Bedrock model is not configured');
    const { ConverseCommand } = getRuntime();
    const commandInput = {
      modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: { maxTokens },
    };
    if (systemPrompt) commandInput.system = [{ text: systemPrompt }];
    // Optional Bedrock Guardrails. NOTE: a cross-region (geographic) guardrail
    // profile routes across the whole geography and there is no Japan-only
    // profile, so enabling this can break in-Japan data residency — the caller
    // is responsible for warning the user. This module just forwards the config.
    if (guardrail?.id) {
      commandInput.guardrailConfig = {
        guardrailIdentifier: guardrail.id,
        guardrailVersion: guardrail.version || 'DRAFT',
      };
    }
    let output;
    try {
      output = await runtimeClient(region).send(
        new ConverseCommand(commandInput),
        { abortSignal: signal },
      );
    } catch (err) {
      // AbortSignal.timeout() surfaces as an AbortError; distinguish a real
      // timeout (reason is a TimeoutError) from a caller cancellation before
      // falling back to the generic SDK error mapping.
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        if (err?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError') {
          throw new Error('Bedrock request timed out', { cause: err });
        }
        throw new Error('Bedrock request was cancelled', { cause: err });
      }
      throw mapAwsError(err);
    }
    const text = extractText(output);
    if (!text.trim() && output?.stopReason === 'max_tokens') {
      // A reasoning model can spend the whole budget thinking; say so instead
      // of the generic "empty analysis".
      throw new Error(`The model used its whole output limit (${maxTokens} tokens) before writing an answer`);
    }
    if (maxBytes && Buffer.byteLength(text) > maxBytes) throw new Error('Bedrock response was too large');
    if (typeof onUsage === 'function') onUsage(converseUsage(output?.usage));
    return text;
  }

  // Best-effort discovery. Any failure returns empty lists so the caller falls
  // back to direct model/inference-profile id entry (fail-open by design). A
  // timeout bounds the two control-plane calls so "test connection" never hangs.
  //
  // A foundation model that AWS marks as callable only through an inference
  // profile (inferenceTypesSupported without ON_DEMAND) is left out: offered on
  // its own it looks like a single-Region model and Converse refuses it
  // ("on-demand throughput isn't supported"). Its profiles (us.…, jp.…) come in
  // through ListInferenceProfiles instead. A model without the field is kept.
  //
  // inferenceProfiles lists which ids are profiles, so the settings UI can
  // group them by the geography AWS gives them (us., eu., apac., jp., au., in.,
  // us-gov., global., and any added later) without a hard-coded prefix list.
  async function listModelCatalog({ region, timeoutMs = 10_000 }) {
    const empty = { models: [], inferenceProfiles: [] };
    if (!region) return empty;
    const abortSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    try {
      const { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } = getControl();
      const client = new BedrockClient({ region });
      const ids = new Set();
      const profileIds = new Set();
      // Speech-to-speech models (Nova Sonic). They list TEXT among their
      // outputs -- and Nova 2.5 Sonic among its inputs too -- so the modality
      // filter lets them in, but they work only over bidirectional streaming
      // and Converse refuses them ("doesn't support the model you provided").
      // They are the models that can answer in SPEECH, or cannot take TEXT.
      const notForConverse = new Set();
      const fm = await client.send(new ListFoundationModelsCommand({ byOutputModality: 'TEXT' }), { abortSignal });
      for (const model of fm?.modelSummaries || []) {
        if (!model?.modelId) continue;
        const inputs = model.inputModalities;
        const outputs = model.outputModalities;
        if ((Array.isArray(inputs) && inputs.length && !inputs.includes('TEXT'))
          || (Array.isArray(outputs) && outputs.includes('SPEECH'))) {
          notForConverse.add(model.modelId);
          continue;
        }
        const types = model.inferenceTypesSupported;
        if (Array.isArray(types) && types.length && !types.includes('ON_DEMAND')) continue;
        ids.add(model.modelId);
      }
      // Inference profiles (incl. geographic CRIS) are optional; ignore failure.
      try {
        let nextToken;
        for (let page = 0; page < 10; page++) {
          const profiles = await client.send(new ListInferenceProfilesCommand({
            maxResults: 1000,
            ...(nextToken ? { nextToken } : {}),
          }), { abortSignal });
          for (const p of profiles?.inferenceProfileSummaries || []) {
            if (!p?.inferenceProfileId) continue;
            if (servesOnly(p, notForConverse)) continue;
            ids.add(p.inferenceProfileId);
            profileIds.add(p.inferenceProfileId);
          }
          const returnedToken = profiles?.nextToken;
          if (!returnedToken || returnedToken === nextToken) break;
          nextToken = returnedToken;
        }
      } catch { /* inference profile listing is optional */ }
      const models = [...ids].sort((a, b) => a.localeCompare(b)).slice(0, 200);
      return { models, inferenceProfiles: models.filter(id => profileIds.has(id)) };
    } catch {
      return empty;
    }
  }

  async function listModels(options) {
    return (await listModelCatalog(options)).models;
  }

  // Best-effort Guardrail discovery for the settings UI. Returns one entry per
  // guardrail with the versions seen (always incl. DRAFT). Any failure (incl.
  // missing bedrock:ListGuardrails permission) returns [] so the UI falls back
  // to manual id/version entry (fail-open by design).
  async function listGuardrails({ region, timeoutMs = 10_000 }) {
    if (!region) return [];
    const abortSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    try {
      const { BedrockClient, ListGuardrailsCommand } = getControl();
      const client = new BedrockClient({ region });
      const byId = new Map();
      let nextToken;
      // Ten pages is a defensive upper bound for best-effort UI discovery. It
      // also protects against a broken service repeatedly returning new tokens.
      for (let page = 0; page < 10; page++) {
        const out = await client.send(new ListGuardrailsCommand({
          maxResults: 100,
          ...(nextToken ? { nextToken } : {}),
        }), { abortSignal });
        for (const guardrail of out?.guardrails || []) {
          if (!guardrail?.id) continue;
          const entry = byId.get(guardrail.id) || {
            id: guardrail.id,
            arn: guardrail.arn || null,
            name: guardrail.name || guardrail.id,
            versions: new Set(),
          };
          if (guardrail.version) entry.versions.add(String(guardrail.version));
          byId.set(guardrail.id, entry);
        }
        const returnedToken = out?.nextToken;
        if (!returnedToken || returnedToken === nextToken) break;
        nextToken = returnedToken;
      }
      return [...byId.values()].map(entry => {
        const versions = [...entry.versions];
        if (!versions.includes('DRAFT')) versions.unshift('DRAFT');
        return { id: entry.id, arn: entry.arn, name: entry.name, versions };
      }).slice(0, 100);
    } catch {
      return [];
    }
  }

  /**
   * Load the SDK, make the region's client and resolve its credentials now,
   * rather than inside the first request that needs them. Measured on the
   * production Hub 2026-10-12: loading the SDK alone is about 82 ms on the
   * thread that answers every request, and the daily AI notification was the
   * first Bedrock call after each restart (P3-190). A failure here is not an
   * error: the request that needs Bedrock will report it.
   */
  async function warm({ region }) {
    if (!region) return false;
    const client = runtimeClient(region);
    try {
      await client.config.credentials();
    } catch {
      // Reported by the first real request instead.
    }
    return true;
  }

  return { converse, listModels, listModelCatalog, listGuardrails, warm };
}

module.exports = { createBedrockTransport, mapAwsError, extractText, converseUsage, bedrockNotInstalledError, BEDROCK_NOT_INSTALLED };
