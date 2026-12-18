# Lemon Squeezy License Key Worker Kit (Cloudflare Workers + D1 + Ed25519)

**Lemon Squeezy shuts down permanently on March 31, 2027** (with official cutover kickoff starting mid-January 2027 and a 14-day mandatory notice buffer by **March 17, 2027**).

If you sell macOS/Windows desktop software, Electron apps, VS Code extensions, JetBrains plugins, Figma plugins, or lifetime-licensed developer tools, Stripe's official migration path creates two immediate blockers:

1. **Zero License Key API Support:** Stripe Managed Payments / Stripe Billing drops `/v1/licenses/activate`, `/v1/licenses/validate`, and `/v1/licenses/deactivate` completely—breaking shipped binaries that phone home to Lemon Squeezy.
2. **96 Unsupported Countries & Lifetime/PayPal Gaps:** Founders outside Stripe's supported countries cannot migrate directly, and historical lifetime buyouts or PayPal subscriptions do not carry over cleanly.

This repository gives you a **100% MIT-licensed, zero-dependency, zero-commission, self-hosted Cloudflare Workers + D1 + WebCrypto Ed25519 drop-in replacement** preserving the exact Lemon Squeezy License API JSON & `application/x-www-form-urlencoded` contract—so shipped clients keep working by swapping only the API base URL.

---

## What Is Included

- `worker.js` — Zero-dependency Cloudflare Worker implementing:
  - `POST /v1/licenses/activate` (seat-limit enforcement, instance creation, optional Ed25519 signed proof)
  - `POST /v1/licenses/validate` (key + instance status/expiry verification + Ed25519 signed proof)
  - `POST /v1/licenses/deactivate` (device deactivation & atomic seat release)
  - `GET /health` (readiness probe)
- `schema.sql` — Production Cloudflare D1 SQLite schema (`licenses` + `license_instances` with foreign-key cascade and indexes).
- `wrangler.jsonc` — Minimal Cloudflare Workers + D1 binding configuration (`$0/mo` Cloudflare free tier handles up to 100,000 requests/day).
- `LICENSE` — Permissive MIT license. Own the code permanently with **zero recurring SaaS fees and zero per-activation commission**.

---

## 3-Minute Self-Hosted Deployment (`wrangler deploy`)

### 1. Create the D1 database and apply `schema.sql`

```bash
npx wrangler d1 create license-compat-db
```

Copy the returned `database_id` into `wrangler.jsonc`, then initialize the schema:

```bash
npx wrangler d1 execute license-compat-db --remote --file=schema.sql
```

### 2. Generate an Ed25519 signing key (for offline-verifiable license receipts)

```bash
node --input-type=module -e '
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
console.log("PRIVATE_JWK (store in Wrangler secret):", JSON.stringify(privJwk));
console.log("PUBLIC_JWK (embed in your desktop app):", JSON.stringify(pubJwk));
'
```

Bind the private JWK as an encrypted Cloudflare Workers secret:

```bash
npx wrangler secret put ED25519_PRIVATE_KEY_JWK
```

### 3. Deploy to your Cloudflare account (`$0/mo` free tier)

```bash
npx wrangler deploy
```

### 4. Seed or import existing Lemon Squeezy keys into D1

```bash
npx wrangler d1 execute license-compat-db --remote --command "
INSERT INTO licenses (license_key, status, activation_limit, product_name, customer_email, created_at)
VALUES ('LS-DEMO-2027-KEY01', 'inactive', 3, 'My Desktop App', 'buyer@example.com', '2026-12-18T00:00:00Z');
"
```

---

## Drop-In Compatibility Verification (`curl`)

Swap `https://api.lemonsqueezy.com` with your deployed Worker URL (`https://licenses.yourdomain.com`):

### Activate a device (`POST /v1/licenses/activate`)

```bash
curl -sS -X POST "https://licenses.yourdomain.com/v1/licenses/activate"   -H "Accept: application/json"   -H "Content-Type: application/x-www-form-urlencoded"   -d "license_key=LS-DEMO-2027-KEY01&instance_name=MacBook-Pro-M4"
```

Returns a Lemon Squeezy-compatible response plus an Ed25519 signed `proof` + `signature`:

```json
{
  "activated": true,
  "error": null,
  "license_key": {
    "id": 1,
    "status": "active",
    "key": "LS-DEMO-2027-KEY01",
    "activation_limit": 3,
    "activation_usage": 1
  },
  "instance": {
    "id": "b6c2c6b4-...",
    "name": "MacBook-Pro-M4"
  },
  "signature": "base64url-ed25519-signature"
}
```

### Validate a license (`POST /v1/licenses/validate`)

```bash
curl -sS -X POST "https://licenses.yourdomain.com/v1/licenses/validate"   -H "Accept: application/json"   -H "Content-Type: application/json"   -d '{"license_key":"LS-DEMO-2027-KEY01","instance_id":"<INSTANCE_ID>"}'
```

### Deactivate a device (`POST /v1/licenses/deactivate`)

```bash
curl -sS -X POST "https://licenses.yourdomain.com/v1/licenses/deactivate"   -H "Accept: application/json"   -H "Content-Type: application/json"   -d '{"license_key":"LS-DEMO-2027-KEY01","instance_id":"<INSTANCE_ID>"}'
```

---

## Need a 48-Hour Full-Stack Migration Off Lemon Squeezy?

This repository is **100% free, zero-commission, self-hosted MIT source code**—fork and deploy it directly with no strings attached.

If your team cannot risk downtime before the **March 31, 2027** cutover and wants a turnkey **48-hour done-for-you migration** covering **Paddle / Polar / Dodo / Stripe checkout cutover, webhook rewrites, historical lifetime license migration into D1, PayPal subscription handoff, and staging parity testing**:

- **Fixed-Price Packages:** `$390` Risk & Cutover Audit · `$1,490` SaaS Payment & Webhook Cutover · `$2,490` Desktop App + License Key Buyout Migration
- **Migration Spec & Live Intake:** https://pastlight.dev/lemonsqueezy-migration.html
- **Direct Engineering Desk:** `hello@pastlight.dev`
