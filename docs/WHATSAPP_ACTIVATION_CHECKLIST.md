# WhatsApp Cloud API activation checklist

**Current mandate:** Controlled activation of the existing number and legitimate customer-initiated conversations are authorized, subject to the unresolved technical, provider-policy, privacy, operational and cost gates in the [Railway runbook](WHATSAPP_RAILWAY_CONTROLLED_ACTIVATION.md). Production migrations, live payments, dispatch and unapproved costs still require separate approval. Owner-reported Registered status is not proof of connectivity.

## Protect the existing number first

- [ ] The owner checks whether Meta offers coexistence for the exact existing number, app and WABA.
      This repository does **not** yet implement the required coexistence history, app-state or
      message-echo synchronization and therefore must not be activated for coexistence.
- [ ] The owner obtains Meta's current explanation of effects on app functionality, chats, history,
      sync, downtime and rollback for each available path.
- [ ] Do not deregister, disconnect, migrate, re-register or transfer this number under this mandate.
      Verify backups/exports independently; a backup does not guarantee Cloud API restoration.
- [ ] Do not delete, deregister, disconnect, migrate, re-register or transfer the number; only the owner enters credentials or verification codes directly in Meta or the authorized secret manager.

## Twelve Meta readiness checks — owner only

- [ ] 1. Identify the existing/intended Meta developer **app** and App ID.
- [ ] 2. Confirm the app's **WhatsApp product** configuration.
- [ ] 3. Confirm its association with the owner-controlled **JATA ATLAS portfolio**.
- [ ] 4. Identify the intended **WhatsApp Business Account ID** (not the portfolio ID).
- [ ] 5. Identify the **Phone Number ID** assigned to the intended number (not its E.164 digits).
- [ ] 6. After a safe deployment and verified public HTTPS, identify the callback as
      `https://<verified-public-host>/api/webhooks/whatsapp`.
- [ ] 7. Generate a unique verify token in the owner's secret manager; configure the same value in
      Meta and `WHATSAPP_VERIFY_TOKEN` (or `META_VERIFY_TOKEN`) without sharing the value.
- [ ] 8. After technical and operational gates are met, complete the callback verification and subscribe the app to the
      WABA `messages` field; verify the actual Meta result.
- [ ] 9. Store an appropriately scoped server-side access token as `WHATSAPP_ACCESS_TOKEN` (or an
      accepted alias), and the app secret as `WHATSAPP_APP_SECRET` (or `META_APP_SECRET`).
- [ ] 10. Check approval of the existing `Jata Atlas` display name; no change is authorized here.
- [ ] 11. Verify current registration status and asset association in WhatsApp Manager. The owner later reported Registered; do not re-register the number.
- [ ] 12. The owner completes any required Meta business/phone verification and legal declarations,
      using accurate documents through Meta's own interfaces.

## Local configuration and operational gates

- [ ] Set the server-side canonical variables documented in the runbook or their tested aliases;
      never paste credentials into chat or Git. `WHATSAPP_BUSINESS_ACCOUNT_ID` is required for account routing; it is not a substitute for the Phone Number ID or app secret.
- [ ] Keep `WHATSAPP_PROVIDER=mock`, `ENABLE_LIVE_WHATSAPP=false` and
      `WHATSAPP_OUTBOUND_ENABLED=false` until technical and operational gates are met. The inbound worker requires its own enabled flag, token and a verified scheduler.
- [ ] Run `npm run whatsapp:preflight` in a secure owner-controlled environment. Assert owner gates
      only when genuinely verified; a PASS does not prove Meta registration or approve activation.
      The BSUID finding is a preflight-only warning, **not a runtime kill switch**: the switches can
      still arm outbound. Keep them disarmed until the gaps and operational safety gates are fixed.
- [ ] Assess earlier personal-detail exposure in Git history and any retention/caches. Two affected PR
      comments were deleted; this is not proof of complete removal. The owner decides any further
      remediation; do not rewrite history without authorization.
- [ ] Recheck public DNS and HTTPS. In this session both `jatafoods.co.ke` and
      `www.jatafoods.co.ke` failed DNS resolution while controls resolved; website HTTPS and the
      production callback were therefore not verified. No DNS or deployment change was made.
- [ ] Complete an independent security, privacy, retention, database and deployment review. The
      WhatsApp model handles one configured business phone; general multi-WABA tenancy is not claimed.
      Meta requires business-scoped user ID support for direct integrations. Phone-less IDs are retained
      for owner review, not fully processed; **activation is blocked** until identity, consent and status
      support is implemented and tested. Unhandled inbound blocks outbound until the owner resolves any
      opt-out and explicitly attests review.
- [ ] After safety gates are met, perform a controlled test only with an owner-approved, consented participant and an approved template when required. Confirm actual Meta acceptance and
      subsequent delivery/read/failure callbacks. No such live test has been performed here.

## Recovery and rollback

Reuse the same `Idempotency-Key` for retries of the same outbound intent. `UNKNOWN` or
`IN_PROGRESS_OR_UNKNOWN` can mean the message was accepted: reconcile with Meta before considering
any new intent. A 429 exposes any bounded `Retry-After`; no automatic resend occurs. The owner-only
handoff endpoint can review or close a handoff, but closing does not enable automation or send.

Use the owner/MFA outbound pause and disarm the outbound/live switches through a controlled deployment change to stop new sends; an
in-flight request may still be accepted or delivered after pause, especially if its database lock was released by a timeout or connection loss. Reconcile unknown attempts. Never delete the account, WABA or number to reset
an error. Controlled activation is authorized, but PR merge remains a separate owner decision.
