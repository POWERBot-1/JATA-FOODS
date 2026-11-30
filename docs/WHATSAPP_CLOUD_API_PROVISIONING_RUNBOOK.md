# WhatsApp Cloud API provisioning runbook — JATA FOODS on JATA ATLAS

Owner-facing checklist for standing up the official Meta WhatsApp Business Platform
integration for **JATA FOODS** (trading brand) under **JATA ATLAS** (registered business).

**Status of this document: NOT EXECUTED.** Nothing in Meta has been created or changed by
the repository or by any agent. Every step below is either already true in code, or must be
performed by the portfolio owner in Meta's own interfaces.

Read the whole document before starting. Steps are ordered; several later steps are
irreversible.

---

## 0. Evidence gate — read this first

The business-verification submission must be supported by **JATA ATLAS's own** documents:

| Document required | Who issues it | What it must show |
| --- | --- | --- |
| Business Name Certificate of Registration | Business Registration Service (Kenya) | Name **JATA ATLAS**, number **BN-L3SMRP7B**, proprietor **Geoffrey Kariuki Gitanya** |
| KRA PIN certificate — proprietor | Kenya Revenue Authority | The **proprietor's** personal PIN. Correct for a sole proprietorship, where the business's tax identity is the individual's. A corporate PIN is not applicable. |
| Proof of address (if Meta asks) | Utility bill, lease, or bank letter | An address matching the registration certificate |

**Do not submit:** a KRA PIN certificate belonging to an individual who is *not* the registered
proprietor, a document for a different business, or a certificate whose details do not match the
portfolio's stated legal identity. A sole proprietorship's tax identity **is** the proprietor's personal
PIN — that match is required, not a defect. Meta compares the submitted legal name against the document; a mismatch is rejected
at best and can permanently restrict the portfolio at worst. If the only document available
names a different taxpayer, stop — the registration must be corrected or reissued first.

> The first upload in this session was a KRA PIN certificate for an unrelated individual
> taxpayer — the wrong file. It was never uploaded to Meta and its contents are not recorded
> here. The owner then supplied the correct Certificate of Registration, assessed below, and the
proprietor's own KRA PIN certificate, which is the correct tax identity for this business structure.

### Certificate of Registration — assessed 2026-11-30

| Field | Certificate | Brief | Match |
| --- | --- | --- | --- |
| Document | Certificate of Registration, Registration of Business Names Act (Cap. 499, s.14) | Certificate of Registration | **yes** |
| Business name | JATA ATLAS | JATA ATLAS | **yes** |
| Business number | BN-L3SMRP7B | BN-L3SMRP7B | **yes** |
| Proprietor | Geoffrey Kariuki Gitanya | Geoffrey Kariuki Gitanya | **yes** |
| Address | Floor 1 Room 1 Makadara, Makadara, Machakos Athi River District Athi River, P.O. Box 280, 00204 — Athi River | same | **yes** |
| Date / place | Nairobi, Tue 08 September 2026 | 8 September 2026 | **yes** (that date is a Tuesday) |

Assessment: **consistent with the brief** — a Business Name registration certificate is the correct
instrument for a sole proprietorship trading as JATA ATLAS, and it is issued by the Business Registration Service,
not KRA. Before submitting to Meta:

1. **Validate it independently.** The certificate carries its own instruction: *"To validate this document send
   the word BRS to 21546."* This repository has no SMS capability and cannot perform that check. The owner should
   run it and keep the reply.
2. **Do not crop or edit it.** Meta accepts scans, but a cropped or annotated image reads as tampered.
3. **Personal KRA PIN of the proprietor — supplied and assessed 2026-11-30.** JATA ATLAS is a sole
   proprietorship, so its tax identity *is* the proprietor's personal KRA PIN. The certificate names
   **Geoffrey Kariuki Gitanya**, the registered proprietor — exactly the relationship Meta must see. A separate
   corporate PIN must **not** be demanded; demanding one would misclassify a sole proprietorship as a limited
   company. The PIN and certificate date are not recorded here.

The image itself is deliberately **not** committed: this repository is public and the certificate is personal
data. Store it with the owner, not in Git. Document SHA-256 as received: `b7e17a824507437d70ced4cc5f1675121fba63f8d7c68af555cb8022bc0cb3f7f`
(recorded so the owner can prove which file was assessed; the hash reveals nothing about the contents).

---

## 1. Meta account prerequisites (owner only)

Meta requires a **personal Facebook account** as the human owner. A business portfolio cannot
exist without one, and it cannot be operated through an API alone.

1. Sign in as **Geoffrey Kariuki Gitanya** with the personal Facebook account that will own
   the portfolio. Do not use a shared, staff, or agency account.
2. Turn on two-factor authentication on that account before creating anything. Losing this
   account means losing the portfolio, the WABA and the number.
3. Confirm the account is not already an admin of another business portfolio you do not
   control.

**Owner action required. Nothing here can be automated.**

---

## 2. Create the Meta Business Portfolio

Use <https://business.facebook.com> → *Business settings* → *Accounts* → *Business portfolio*.

| Field | Value |
| --- | --- |
| Business portfolio name | `JATA ATLAS` |
| Your name | Geoffrey Kariuki Gitanya |
| Business email | a mailbox the owner controls and will keep |
| Legal business name | `JATA ATLAS` |
| Business address | Floor 1, Room 1, Makadara, Machakos Athi River District, Athi River, P.O. Box 280, 00204, Kenya |
| Business phone | a line the owner answers |
| Website | the JATA FOODS storefront domain, if it is live |

**Registered legal identity = JATA ATLAS. Trading brand = JATA FOODS.** Enter JATA ATLAS as the
legal business name. Do **not** enter JATA FOODS as the legal entity: it is the operating brand,
not a separately registered company, and presenting it as one is a false declaration.

**Owner action required.**

---

## 3. Business verification

Business settings → *Security centre* → *Business verification*.

Submit the correct JATA ATLAS document set from step 0. Meta may additionally require:

- a phone or email confirmation on the business contact,
- a domain-ownership check if a website is supplied,
- a selfie/liveness check or government ID for the named admin (this is normal, and it is
  the point at which many operators are surprised — have the ID ready).

Record the **verification case ID** and the final decision. Do not proceed to sending until
the decision is *verified*.

**Owner action required. This is the gate that most commonly blocks activation for days.**

---

## 4. Create the Meta developer app

Use <https://developers.facebook.com> → *My Apps* → *Create app*.

1. App type: **Business**.
2. Link the app to the **JATA ATLAS** portfolio created in step 2 — not to a personal
   portfolio, or the app cannot be claimed by the business later.
3. Add the **WhatsApp** product to the app.
4. Note the **App ID** (safe to record). The **App Secret** is a credential: keep it in the
   secret manager, never in Git, never in chat.

**Owner action required** (creating an app requires an authenticated browser session).

---

## 5. Create the WhatsApp Business Account and register the number

WhatsApp Manager → *Accounts* → *WhatsApp accounts* → create a WABA inside JATA ATLAS.

Then add the dedicated number **+254724317010**.

### 5a. Migration gate — this step destroys data

The number is currently registered on the **WhatsApp Business mobile app**. Meta permits only
one registration per number: to use it on Cloud API it must first be **deleted from the app**.
Deletion **erases the app's chat history and media**, and it is not reversible.

Before deleting anything:

1. In the WhatsApp Business app: *Settings* → *Chats* → *Chat backup* → back up to Google
   Drive, and confirm the backup completed with a visible timestamp.
2. Export any conversation the business needs for records.
3. Confirm the app's catalog, quick replies, labels and away messages; these do **not** carry
   over and must be recreated.
4. Decide the cutover window. During migration the number cannot receive messages on either
   platform.

Then delete the number from the app and add it in WhatsApp Manager.

**Owner action required. No agent and no script may perform this step.** The repository
configuration `WHATSAPP_NUMBER_CURRENT_LOCATION` is set to `business_app` until the owner
changes it, and the preflight refuses to report ready while it is.

### 5b. Verify the number

WhatsApp Manager sends an **OTP by SMS or voice**. Enter it in the UI; this is the *number
verification* step. It is separate from the *registration* PIN below.

### 5c. Set the two-step verification PIN

Choose a six-digit PIN. It is used to register the number against the Cloud API and to
re-register after any reset. Store it in the password manager — Meta cannot display it again,
and a lost PIN requires waiting out a reset period. Never send it in chat.

**Owner action required for 5b and 5c.**

### 5d. Record the identifiers

From WhatsApp Manager, copy into the secret manager:

- **WhatsApp Business Account ID** (WABA ID)
- **Phone Number ID** — a long numeric ID, *not* the phone number itself
- Display name as submitted, and whether it was approved

---

## 6. System-user token (least privilege)

Business settings → *Users* → *System users* → add a system user named e.g.
`jata-foods-cloud-api`, role **Employee**, then *Assign assets*: the JATA ATLAS WABA (full
control) and the Meta app (develop app).

Generate a token with the minimum scopes:

```
whatsapp_business_messaging
whatsapp_business_management
```

Use the app secret from step 4 for webhook signature verification. A **temporary user token
from the Graph API Explorer expires within hours** and must never be deployed; the repository
requires a system-user token of at least 40 characters and refuses placeholders.

**Owner action required.**

---

## 7. Environment configuration

Set these in the deployment's secret manager — never in Git, never in a `.env` committed to
the repository, never in client-visible variables:

```dotenv
WHATSAPP_BUSINESS_PHONE_E164=+254724317010
WHATSAPP_NUMBER_CURRENT_LOCATION=cloud_api       # only after step 5a is complete
WHATSAPP_PHONE_NUMBER_ID=<from step 5d>
WHATSAPP_CLOUD_API_VERSION=v21.0                 # pin an actually-supported version
WHATSAPP_ACCESS_TOKEN=<system-user token>
WHATSAPP_APP_SECRET=<32+ char app secret>
WHATSAPP_VERIFY_TOKEN=<32+ random URL-safe chars you generate>

# Keep disarmed until every gate is confirmed:
WHATSAPP_PROVIDER=mock
ENABLE_LIVE_WHATSAPP=false
```

Generate the verify token locally so it is never chosen by a model:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Then verify the whole set without exposing any value:

```bash
npm run whatsapp:preflight
```

Every `[BLOCKED]` finding names the exact remedy. `[HUMAN]` findings are the owner gates in
step 9 — they cannot be satisfied by configuration, only asserted with `--assert-gate` once
genuinely true.

---

## 8. Webhook configuration

Meta app → *WhatsApp* → *Configuration* → *Webhook*.

| Field | Value |
| --- | --- |
| Callback URL | `https://<deployment-host>/api/webhooks/whatsapp` |
| Verify token | the same `WHATSAPP_VERIFY_TOKEN` value |
| Subscribed fields | `messages` (required); add `message_template_status_update` if template status is needed |

The route already:

- answers Meta's GET challenge **only** when `hub.mode=subscribe`, a challenge of at most
  1024 characters, and a 32–256 character URL-safe verify token match (`403` otherwise);
- verifies `X-Hub-Signature-256` as HMAC-SHA256 over the **raw** request bytes with the app
  secret, rejecting short secrets, malformed headers and mismatches;
- caps the body at 3 MB and requires `application/json`;
- deduplicates exact payloads transactionally, returning `EVENT_ALREADY_RECEIVED` on replay;
- checks both the Phone Number ID **and** the display number against configuration;
- never sends a message in response to a webhook.

The callback host must be public HTTPS. A tunnel is acceptable for a smoke test, but its URL
changes and Meta will retry against a stale URL; use a stable host for the real subscription.

**Owner action required: enter the URL and token in Meta's UI, then press Verify and Save.**

---

## 9. Owner-only gates

These cannot be completed by code, by an agent, or by any credential:

| Gate | Where | Evidence to keep |
| --- | --- | --- |
| Portfolio owned by the operator | Business settings | Portfolio ID + admin name |
| Business verification approved | Security centre | Decision + case ID |
| Meta Business Terms and WhatsApp Business Terms accepted | Business settings / WhatsApp Manager | Date accepted |
| Number OTP confirmed | WhatsApp Manager | Timestamp |
| Display name approved | WhatsApp Manager | Decision |
| Number deleted from the WhatsApp Business app, with backup confirmed | WhatsApp Business app | Backup timestamp |

Only after each is genuinely true:

```bash
npm run whatsapp:preflight -- \
  --assert-gate portfolio_owned_by_operator \
  --assert-gate business_identity_verified \
  --assert-gate legal_terms_accepted \
  --assert-gate number_otp_confirmed \
  --assert-gate display_name_approved
```

Asserting a gate that is not true makes the preflight lie, and the preflight is the only thing
standing between a misconfiguration and a message sent to a real customer.

---

## 10. Activation sequence

Activate only after the preflight is fully green **and** the owner has approved activation in
writing.

1. Set `WHATSAPP_PROVIDER=meta_cloud_api` and `ENABLE_LIVE_WHATSAPP=true` in the secret
   manager. Both are required; either one alone is deliberately insufficient.
2. Deploy and confirm the webhook verify handshake succeeds from Meta's side.
3. Send a template message **to the owner's own number first**, and confirm delivery, the
   webhook echo, and the delivery-status event.
4. Only then widen to other consenting recipients.

## 11. Rollback

Set `ENABLE_LIVE_WHATSAPP=false` (or `WHATSAPP_PROVIDER=mock`) and redeploy. The transport
fails closed; no in-flight message is retried by the application. Do not delete the WABA or
the number to "reset" a problem — deletion is irreversible and loses the number.

---

## What remains blocked in this repository

| Item | Status |
| --- | --- |
| Meta Business Portfolio creation | **BLOCKED** — owner-only, no network path from the build environment |
| Business verification submission | **BLOCKED** — requires JATA ATLAS's own documents |
| WABA and developer app creation | **BLOCKED** — owner-only |
| Number migration off the WhatsApp Business app | **BLOCKED** — destructive, owner-only |
| Cloud API registration and OTP | **BLOCKED** — owner-only |
| Live sending transport | **NOT IMPLEMENTED** — `sendWhatsAppTemplate` throws by design |
| Webhook receive path | **PASS** — implemented and tested |

---

## Evidence assessment — proprietor KRA PIN certificate (2026-11-30)

| Question | Answer |
| --- | --- |
| Does it belonging to an individual disqualify it? | **No.** JATA ATLAS is a sole proprietorship under the Business Names Act; its tax identity *is* the proprietor's personal PIN. |
| Does the name match the registered proprietor? | **Yes** — the certificate names Geoffrey Kariuki Gitanya, who is the proprietor named on BN-L3SMRP7B. |
| Is a separate corporate PIN required? | **No**, and demanding one would misclassify the business. |
| Is the address consistent? | **Consistent** — same postal code and Machakos/Athi River locality as the registration certificate. |
| Is it committed to the repository? | **No.** The PIN, certificate date and email are not recorded, here or anywhere in the tree. |

Privacy handling: the certificate and PIN are **not** in the repository, its history, its working
tree, or any public PR comment (verified across all four). They stay with the owner and are
uploaded only through Meta's own verification interface.

## Acceptance-gate status (what a green test run does and does not mean)

`lib/services/whatsapp-acceptance-gates.integration.test.ts` (7 tests, disposable PostgreSQL)
proves the application-side gates:

| Gate | Evidence | Status |
| --- | --- | --- |
| HMAC signature over raw bytes | altered body and wrong secret both rejected | **PASS** |
| Phone-number routing | correctly signed payload for another number refused | **PASS** |
| Replay / concurrent duplicate | 4 concurrent deliveries → exactly 1 accepted, 1 message row | **PASS** |
| Failed status event | recorded with the raw provider code, no message invented | **PASS** |
| Unknown sender | no buyer created, handoff not an answer | **PASS** |
| Idempotent re-processing | second pass reports `duplicate`, still 1 message row | **PASS** |

What this does **not** prove: that a WABA, app or number exists, that the number is eligible,
that the webhook endpoint is reachable from Meta, or that a token is valid. Those require Meta.

## Owner-gate checklist for activation

Do not arm live sending until every row is genuinely true and asserted with `--assert-gate`.

| # | Gate | Evidence to keep |
| --- | --- | --- |
| 1 | Portfolio created, legal name JATA ATLAS | Portfolio ID |
| 2 | Business verification approved | Case ID + decision |
| 3 | WABA created under that portfolio | WABA ID |
| 4 | Meta app created, WhatsApp product added, linked to portfolio | App ID |
| 5 | Display name submitted and approved | Decision |
| 6 | WhatsApp Business app chats backed up, timestamp confirmed | Screenshot of backup |
| 7 | Number deleted from the WhatsApp Business app | Timestamp |
| 8 | Number added in WhatsApp Manager, OTP entered | Timestamp |
| 9 | Two-step PIN set and stored in the password manager | — |
| 10 | System-user token created with the two least-privilege scopes | Creation date |
| 11 | Webhook URL and verify token configured, handshake succeeded | Meta's green "Verified" |
| 12 | `npm run whatsapp:preflight` exits 0 | Terminal output |
| 13 | Owner approves activation in writing | This thread |

Gate 6 must precede gate 7. Migration is destructive and irreversible; there is no rollback that
restores the app's chat history.
