import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { getModelInfo } from "@/sse/services/model.js";
import { resolveProviderId } from "@/shared/constants/providers.js";

export const ROUTING_MODE = Object.freeze({
  UNRESTRICTED: "unrestricted",
  RESTRICTED: "restricted",
});

export async function resolveApiKeyRoutingContext({
  apiKey,
  requireApiKey,
  lookup = getApiKeyByKey,
}) {
  if (!apiKey) {
    return requireApiKey
      ? { ok: false, status: 401, message: "Missing API key" }
      : { ok: true, mode: ROUTING_MODE.UNRESTRICTED, key: null };
  }

  const key = await lookup(apiKey);
  if (!key?.isActive) {
    return requireApiKey
      ? { ok: false, status: 401, message: "Invalid API key" }
      : { ok: true, mode: ROUTING_MODE.UNRESTRICTED, key: null };
  }

  const baseContext = {
    ok: true,
    key,
    activeConnections: key.activeConnections || null,
  };

  // Keys created before the custom provider-routing columns (and narrow test
  // doubles from upstream access-control) omit the field entirely. Missing and
  // explicit null both mean inherit the global provider set.
  if (key.activeProviders == null) {
    return { ...baseContext, mode: ROUTING_MODE.UNRESTRICTED };
  }

  return {
    ...baseContext,
    mode: ROUTING_MODE.RESTRICTED,
    activeProviders: new Set(key.activeProviders),
  };
}

export function getAllowedConnectionIds(context, providerId) {
  const canonicalId = resolveProviderId(providerId);
  const configured = context?.activeConnections?.[canonicalId];
  return Array.isArray(configured) ? new Set(configured) : null;
}

export function isProviderActive(context, providerId) {
  return context.mode === ROUTING_MODE.UNRESTRICTED || context.activeProviders?.has(providerId) === true;
}

export async function filterModelCandidates(models, context, resolveModelInfo = getModelInfo, resolveCombo = null, path = new Set()) {
  if (context.mode === ROUTING_MODE.UNRESTRICTED) return models;

  const allowedModels = [];
  for (const model of models) {
    if (typeof model !== "string" || path.has(model)) continue;
    if (resolveCombo && !model.includes("/")) {
      const nested = await resolveCombo(model);
      if (Array.isArray(nested)) {
        const children = await filterModelCandidates(nested, context, resolveModelInfo, resolveCombo, new Set(path).add(model));
        if (children.length) allowedModels.push(model);
        continue;
      }
    }
    const modelInfo = await resolveModelInfo(model);
    if (modelInfo?.provider && isProviderActive(context, modelInfo.provider)) {
      allowedModels.push(model);
    }
  }
  return allowedModels;
}
