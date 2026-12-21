import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { isKeyExpired, limitPeriodBounds } from "@/shared/utils/keyLimits.js";

function limitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

export function parseActiveProviders(value) {
  if (value == null) return null;
  const parsed = parseJson(value, null);
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((id) => typeof id !== "string" || !id.trim())) {
    console.warn("[DB][apiKeys] malformed activeProviders; using inherited mode");
    return null;
  }
  return [...new Set(parsed)];
}

function invalidActiveConnections(message, strict) {
  if (strict) throw new TypeError(message);
  console.warn("[DB][apiKeys] malformed activeConnections; using inherited mode");
  return null;
}

function normalizeActiveConnections(value, {
  rejectMalformed = false,
  rejectCanonicalCollisions = false,
} = {}) {
  if (value == null) return null;
  const parsed = parseJson(value, null);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    return invalidActiveConnections("activeConnections must be a provider mapping", rejectMalformed);
  }
  const normalized = {};
  for (const [providerId, ids] of Object.entries(parsed)) {
    if (!providerId.trim() || !Array.isArray(ids) || ids.length === 0) {
      return invalidActiveConnections("activeConnections must contain non-empty connection arrays", rejectMalformed);
    }
    if (ids.some((id) => typeof id !== "string" || !id.trim())) {
      return invalidActiveConnections("activeConnections contains an invalid connection ID", rejectMalformed);
    }
    const canonicalProviderId = resolveProviderAlias(providerId.trim());
    if (Object.hasOwn(normalized, canonicalProviderId)) {
      return invalidActiveConnections(
        `Duplicate provider after canonicalization: ${canonicalProviderId}`,
        rejectCanonicalCollisions,
      );
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length !== ids.length) {
      return invalidActiveConnections(
        "activeConnections contains duplicate connection IDs",
        rejectMalformed,
      );
    }
    normalized[canonicalProviderId] = uniqueIds;
  }
  return Object.keys(normalized).length === 0 ? null : normalized;
}

export function parseActiveConnections(value) {
  return normalizeActiveConnections(value);
}

export function parseActiveConnectionsForImport(value, providerConnections = []) {
  const normalized = normalizeActiveConnections(value, {
    rejectMalformed: true,
    rejectCanonicalCollisions: true,
  });
  return validateImportedConnectionOwnership(normalized, providerConnections);
}

export function parseActiveConnectionsForLegacyImport(
  value,
  providerConnections = [],
) {
  const normalized = normalizeActiveConnections(value, {
    rejectMalformed: false,
    // Alias collisions are semantic conflicts, not historical shape drift.
    // Rejecting them avoids silently broadening an ambiguous key policy.
    rejectCanonicalCollisions: true,
  });
  return validateImportedConnectionOwnership(normalized, providerConnections);
}

function validateImportedConnectionOwnership(normalized, providerConnections) {
  if (normalized === null) return null;

  const connectionProviders = new Map(
    providerConnections.map((connection) => [
      connection.id,
      resolveProviderAlias(connection.provider),
    ]),
  );
  for (const [providerId, connectionIds] of Object.entries(normalized)) {
    for (const connectionId of connectionIds) {
      const owner = connectionProviders.get(connectionId);
      // Missing IDs are intentionally retained as stale explicit selections,
      // which routing treats as an empty allowlist rather than inheritance.
      if (owner && owner !== providerId) {
        throw new TypeError(
          `Connection ${connectionId} belongs to provider ${owner}, not ${providerId}`,
        );
      }
    }
  }
  return normalized;
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    activeProviders: parseActiveProviders(row.activeProviders),
    activeConnections: parseActiveConnections(row.activeConnections),
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    limit: limitFromColumns(row),
    expiresAt: row.expiresAt || null,
  };
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

// Backward-compatible name used by the custom provider/connection routing.
export const getApiKeyByValue = getApiKeyByKey;

export async function createApiKey(name, machineId, limits = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    note: null,
    key: result.key,
    machineId,
    isActive: true,
    activeProviders: null,
    activeConnections: null,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    limit: limits.limit || null,
    expiresAt: limits.expiresAt || null,
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(
      id, key, name, machineId, isActive,
      activeProviders, activeConnections,
      accessRestricted, accessAllow, createdAt, note, limitType, limitValue, limitReset, expiresAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1,
      null, null,
      cols.accessRestricted, cols.accessAllow, apiKey.createdAt, apiKey.note || null, ...limitToColumns(apiKey.limit), apiKey.expiresAt,
    ],
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  if (Object.hasOwn(data, "activeProviders")) {
    if (data.activeProviders !== null &&
        (!Array.isArray(data.activeProviders) || data.activeProviders.length === 0 ||
         data.activeProviders.some((provider) => typeof provider !== "string" || !provider.trim()))) {
      throw new TypeError("activeProviders must be null or a non-empty array");
    }
  }
  let activeConnections;
  if (Object.hasOwn(data, "activeConnections")) {
    activeConnections = data.activeConnections === null
      ? null
      : parseActiveConnections(data.activeConnections);
    if (activeConnections === null) {
      throw new TypeError("activeConnections must be null or a non-empty provider mapping");
    }
  }
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = {
      ...rowToKey(row),
      ...data,
      ...(Object.hasOwn(data, "activeConnections") ? { activeConnections } : {}),
    };
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET
        key = ?, name = ?, machineId = ?, isActive = ?,
        activeProviders = ?, activeConnections = ?,
        accessRestricted = ?, accessAllow = ?, note = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ?
       WHERE id = ?`,
      [
        merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0,
        merged.activeProviders === null ? null : stringifyJson(merged.activeProviders),
        merged.activeConnections === null ? null : stringifyJson(merged.activeConnections),
        cols.accessRestricted, cols.accessAllow, merged.note || null, ...limitToColumns(merged.limit), merged.expiresAt || null, id,
      ],
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive, expiresAt FROM apiKeys WHERE key = ?`, [key]);
  if (!row || isKeyExpired(row)) return false;
  return row.isActive === 1 || row.isActive === true;
}

/** Spend of `key` in its limit's current reset period: { cost, tokens }. */
export async function getApiKeyPeriodUsage(key, reset, now = new Date()) {
  const db = await getAdapter();
  const { start } = limitPeriodBounds(reset, now);
  const row = db.get(
    `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens
     FROM usageHistory WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [key, start.toISOString()] : [key]
  );
  return { cost: row?.cost || 0, tokens: row?.tokens || 0 };
}
