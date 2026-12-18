function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
    },
  });
}

async function parseBody(request) {
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    return await request.json();
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    const fd = await request.formData();
    const out = {};
    for (const [k, v] of fd.entries()) {
      out[k] = String(v);
    }
    return out;
  }
  const txt = await request.text();
  if (!txt.trim()) return {};
  try {
    return JSON.parse(txt);
  } catch {
    const params = new URLSearchParams(txt);
    const out = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return out;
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
  const jwk = JSON.parse(jwkRaw);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
  const msg = new TextEncoder().encode(JSON.stringify(claimObj));
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, msg));
  return toBase64Url(sig);
}

function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts < Date.now();
}

function formatLicenseRow(row) {
  return {
    id: row.id,
    status: row.status,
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
  const body = await parseBody(request);
  const keyStr = String(body.license_key || "").trim();
  const instName = String(body.instance_name || "").trim();
  if (!keyStr || !instName) {
    return jsonResp({ activated: false, error: "license_key and instance_name are required" }, 400);
  }
  const lic = await env.DB.prepare("SELECT * FROM licenses WHERE license_key = ?").bind(keyStr).first();
  if (!lic) {
    return jsonResp({ activated: false, error: "license_key not found" }, 404);
  }
  if (lic.status === "disabled" || isExpired(lic.expires_at)) {
    return jsonResp({ activated: false, error: "license_key is disabled or expired", license_key: formatLicenseRow(lic), meta: formatMetaRow(lic) }, 400);
  }
  if (lic.activation_limit > 0 && lic.activation_usage >= lic.activation_limit) {
    return jsonResp({ activated: false, error: "activation_limit reached", license_key: formatLicenseRow(lic), meta: formatMetaRow(lic) }, 400);
  }
  const instId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO license_instances (instance_id, license_id, name, created_at) VALUES (?, ?, ?, ?)").bind(instId, lic.id, instName, nowIso),
    env.DB.prepare("UPDATE licenses SET activation_usage = activation_usage + 1, status = 'active' WHERE id = ?").bind(lic.id),
  ]);
  const updated = { ...lic, activation_usage: lic.activation_usage + 1, status: "active" };
  const instance = { id: instId, name: instName, created_at: nowIso };
  const claim = { license_key: keyStr, instance_id: instId, status: "active", expires_at: lic.expires_at, issued_at: nowIso };
  const signature = await signProof(env, claim);
  return jsonResp({ activated: true, error: null, license_key: formatLicenseRow(updated), instance, meta: formatMetaRow(updated), proof: claim, signature }, 200);
}

async function handleValidate(request, env) {
  const body = await parseBody(request);
  const keyStr = String(body.license_key || "").trim();
  const instId = String(body.instance_id || "").trim();
  if (!keyStr) {
    return jsonResp({ valid: false, error: "license_key is required" }, 400);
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
  return jsonResp({ valid: ok, error: ok ? null : "license_key is disabled or expired", license_key: formatLicenseRow(lic), instance, meta: formatMetaRow(lic), proof: claim, signature }, 200);
}

async function handleDeactivate(request, env) {
  const body = await parseBody(request);
  const keyStr = String(body.license_key || "").trim();
  const instId = String(body.instance_id || "").trim();
  if (!keyStr || !instId) {
    return jsonResp({ deactivated: false, error: "license_key and instance_id are required" }, 400);
  }
  const lic = await env.DB.prepare("SELECT * FROM licenses WHERE license_key = ?").bind(keyStr).first();
  if (!lic) {
    return jsonResp({ deactivated: false, error: "license_key not found" }, 404);
  }
  const del = await env.DB.prepare("DELETE FROM license_instances WHERE license_id = ? AND instance_id = ?").bind(lic.id, instId).run();
  if (!del.meta || del.meta.changes < 1) {
    return jsonResp({ deactivated: false, error: "instance_id not found", license_key: formatLicenseRow(lic), meta: formatMetaRow(lic) }, 404);
  }
  const nextUsage = Math.max(0, lic.activation_usage - 1);
  const nextStatus = nextUsage === 0 ? "inactive" : lic.status;
  await env.DB.prepare("UPDATE licenses SET activation_usage = ?, status = ? WHERE id = ?").bind(nextUsage, nextStatus, lic.id).run();
  const updated = { ...lic, activation_usage: nextUsage, status: nextStatus };
  return jsonResp({ deactivated: true, error: null, license_key: formatLicenseRow(updated), meta: formatMetaRow(updated) }, 200);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return jsonResp({ ok: true }, 204);
    }
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResp({ ok: true, service: "ed25519-license-compat", runtime: "cloudflare-workers" }, 200);
    }
    if (request.method === "POST" && url.pathname === "/v1/licenses/activate") {
      return await handleActivate(request, env);
    }
    if (request.method === "POST" && url.pathname === "/v1/licenses/validate") {
      return await handleValidate(request, env);
    }
    if (request.method === "POST" && url.pathname === "/v1/licenses/deactivate") {
      return await handleDeactivate(request, env);
    }
    return jsonResp({ error: "Not found" }, 404);
  },
};
