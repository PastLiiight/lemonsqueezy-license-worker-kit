const CORS_HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
};

const MAX_BODY_BYTES = 16384;
const MAX_FIELD_LEN = 256;

function jsonResp(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

async function parseBody(request) {
  const txt = await request.text();
  if (txt.length > MAX_BODY_BYTES) {
    return { ok: false, error: "request body too large" };
  }
  const trimmed = txt.trim();
  if (!trimmed) {
    return { ok: true, data: {} };
  }
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "invalid JSON object body" };
      }
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, error: "malformed JSON body" };
    }
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(trimmed);
    const out = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return { ok: true, data: out };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, data: parsed };
    }
    return { ok: false, error: "invalid JSON object body" };
  } catch {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return { ok: false, error: "malformed JSON body" };
    }
    const params = new URLSearchParams(trimmed);
    const out = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return { ok: true, data: out };
  }
}

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function signProof(env, claimObj) {
  const jwkRaw = env && env.ED25519_PRIVATE_KEY_JWK;
  if (!jwkRaw) return null;
  try {
    const jwk = typeof jwkRaw === "string" ? JSON.parse(jwkRaw) : jwkRaw;
    if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.d) {
      return null;
    }
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const msg = new TextEncoder().encode(JSON.stringify(claimObj));
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, msg));
    return toBase64Url(sig);
  } catch {
    return null;
  }
}

function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return true;
  return ts <= Date.now();
}

function effectiveStatus(row) {
  if (row.status === "disabled") return "disabled";
  if (isExpired(row.expires_at)) return "expired";
  return row.status;
}

function formatLicenseRow(row) {
  return {
    id: row.id,
    status: effectiveStatus(row),
    key: row.license_key,
    activation_limit: row.activation_limit,
    activation_usage: row.activation_usage,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

function formatMetaRow(row) {
  return {
    store_id: row.store_id || 0,
    order_id: row.order_id || 0,
    product_id: row.product_id || 0,
    product_name: row.product_name || "",
    variant_id: row.variant_id || 0,
    variant_name: row.variant_name || "",
    customer_id: row.customer_id || 0,
    customer_name: row.customer_name || "",
    customer_email: row.customer_email || "",
  };
}

async function handleActivate(request, env) {
  const parsed = await parseBody(request);
  if (!parsed.ok) {
    return jsonResp({ activated: false, error: parsed.error }, 400);
  }
  const body = parsed.data;
  const keyStr = String(body.license_key || "").trim();
  const instName = String(body.instance_name || "").trim();
  if (!keyStr || !instName) {
    return jsonResp({ activated: false, error: "license_key and instance_name are required" }, 400);
  }
  if (keyStr.length > MAX_FIELD_LEN || instName.length > MAX_FIELD_LEN) {
    return jsonResp({ activated: false, error: "license_key or instance_name exceeds maximum length" }, 400);
  }
  const lic = await env.DB.prepare("SELECT * FROM licenses WHERE license_key = ?").bind(keyStr).first();
  if (!lic) {
    return jsonResp({ activated: false, error: "license_key not found" }, 404);
  }
  if (lic.status === "disabled" || isExpired(lic.expires_at)) {
    return jsonResp({ activated: false, error: "license_key is disabled or expired", license_key: formatLicenseRow(lic), meta: formatMetaRow(lic) }, 400);
  }
  const reserve = await env.DB.prepare(
    "UPDATE licenses SET activation_usage = activation_usage + 1, status = 'active' WHERE id = ? AND status != 'disabled' AND (activation_limit = 0 OR activation_usage < activation_limit)"
  ).bind(lic.id).run();
  if (!reserve.meta || reserve.meta.changes < 1) {
    const fresh = await env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(lic.id).first();
    const row = fresh || lic;
    const msg = row.status === "disabled" ? "license_key is disabled or expired" : "activation_limit reached";
    return jsonResp({ activated: false, error: msg, license_key: formatLicenseRow(row), meta: formatMetaRow(row) }, 400);
  }
  const instId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO license_instances (instance_id, license_id, name, created_at) VALUES (?, ?, ?, ?)"
    ).bind(instId, lic.id, instName, nowIso).run();
  } catch {
    await env.DB.prepare(
      "UPDATE licenses SET activation_usage = MAX(0, activation_usage - 1), status = CASE WHEN status = 'disabled' THEN 'disabled' WHEN activation_usage - 1 <= 0 THEN 'inactive' ELSE status END WHERE id = ?"
    ).bind(lic.id).run();
    return jsonResp({ activated: false, error: "failed to record license instance" }, 500);
  }
  const updated = (await env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(lic.id).first()) || {
    ...lic,
    activation_usage: lic.activation_usage + 1,
    status: "active",
  };
  const claim = { license_key: keyStr, instance_id: instId, status: "active", expires_at: updated.expires_at, issued_at: nowIso };
  const signature = await signProof(env, claim);
  return jsonResp({
    activated: true,
    error: null,
    license_key: formatLicenseRow(updated),
    instance: { id: instId, name: instName, created_at: nowIso },
    meta: formatMetaRow(updated),
    proof: claim,
    signature,
  }, 200);
}

async function handleValidate(request, env) {
  const parsed = await parseBody(request);
  if (!parsed.ok) {
    return jsonResp({ valid: false, error: parsed.error }, 400);
  }
  const body = parsed.data;
  const keyStr = String(body.license_key || "").trim();
  const instId = String(body.instance_id || "").trim();
  if (!keyStr) {
    return jsonResp({ valid: false, error: "license_key is required" }, 400);
  }
  if (keyStr.length > MAX_FIELD_LEN || instId.length > MAX_FIELD_LEN) {
    return jsonResp({ valid: false, error: "license_key or instance_id exceeds maximum length" }, 400);
  }
  const lic = await env.DB.prepare("SELECT * FROM licenses WHERE license_key = ?").bind(keyStr).first();
  if (!lic) {
    return jsonResp({ valid: false, error: "license_key not found" }, 404);
  }
  let instance = null;
  if (instId) {
    const instRow = await env.DB.prepare("SELECT instance_id, name, created_at FROM license_instances WHERE license_id = ? AND instance_id = ?").bind(lic.id, instId).first();
    if (!instRow) {
      return jsonResp({ valid: false, error: "instance_id not found", license_key: formatLicenseRow(lic), instance: null, meta: formatMetaRow(lic) }, 404);
    }
    instance = { id: instRow.instance_id, name: instRow.name, created_at: instRow.created_at };
  }
  const ok = lic.status !== "disabled" && !isExpired(lic.expires_at);
  const nowIso = new Date().toISOString();
  const claim = { license_key: keyStr, instance_id: instId || null, valid: ok, expires_at: lic.expires_at, checked_at: nowIso };
  const signature = ok ? await signProof(env, claim) : null;
  return jsonResp({
    valid: ok,
    error: ok ? null : "license_key is disabled or expired",
    license_key: formatLicenseRow(lic),
    instance,
    meta: formatMetaRow(lic),
    proof: claim,
    signature,
  }, 200);
}

async function handleDeactivate(request, env) {
  const parsed = await parseBody(request);
  if (!parsed.ok) {
    return jsonResp({ deactivated: false, error: parsed.error }, 400);
  }
  const body = parsed.data;
  const keyStr = String(body.license_key || "").trim();
  const instId = String(body.instance_id || "").trim();
  if (!keyStr || !instId) {
    return jsonResp({ deactivated: false, error: "license_key and instance_id are required" }, 400);
  }
  if (keyStr.length > MAX_FIELD_LEN || instId.length > MAX_FIELD_LEN) {
    return jsonResp({ deactivated: false, error: "license_key or instance_id exceeds maximum length" }, 400);
  }
  const lic = await env.DB.prepare("SELECT * FROM licenses WHERE license_key = ?").bind(keyStr).first();
  if (!lic) {
    return jsonResp({ deactivated: false, error: "license_key not found" }, 404);
  }
  const del = await env.DB.prepare("DELETE FROM license_instances WHERE license_id = ? AND instance_id = ?").bind(lic.id, instId).run();
  if (!del.meta || del.meta.changes < 1) {
    return jsonResp({ deactivated: false, error: "instance_id not found", license_key: formatLicenseRow(lic), meta: formatMetaRow(lic) }, 404);
  }
  await env.DB.prepare(
    "UPDATE licenses SET activation_usage = MAX(0, activation_usage - 1), status = CASE WHEN status = 'disabled' THEN 'disabled' WHEN activation_usage - 1 <= 0 THEN 'inactive' ELSE status END WHERE id = ?"
  ).bind(lic.id).run();
  const updated = (await env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(lic.id).first()) || lic;
  return jsonResp({ deactivated: true, error: null, license_key: formatLicenseRow(updated), meta: formatMetaRow(updated) }, 200);
}

const LICENSE_PATHS = new Set([
  "/v1/licenses/activate",
  "/v1/licenses/validate",
  "/v1/licenses/deactivate",
]);

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return jsonResp({ error: "Method not allowed" }, 405, { Allow: "GET, OPTIONS" });
      }
      return jsonResp({ ok: true, service: "ed25519-license-compat", runtime: "cloudflare-workers" }, 200);
    }
    if (LICENSE_PATHS.has(url.pathname)) {
      if (request.method !== "POST") {
        return jsonResp({ error: "Method not allowed" }, 405, { Allow: "POST, OPTIONS" });
      }
      if (url.pathname === "/v1/licenses/activate") {
        return await handleActivate(request, env);
      }
      if (url.pathname === "/v1/licenses/validate") {
        return await handleValidate(request, env);
      }
      return await handleDeactivate(request, env);
    }
    return jsonResp({ error: "Not found" }, 404);
  },
};
