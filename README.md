# JATA FOODS

**Independent product. Independent GitHub repository. Independent engineering lifecycle.**

JATA FOODS is a Kenya-focused, WhatsApp-native poultry, foodservice and hospitality supply marketplace.

- Customer WhatsApp: **0724317010** (Meta Business Platform ownership/registration and API connection must be verified before activation).
- Customer-facing commerce: WhatsApp only.
- Core categories: poultry, eggs, pantry, kitchen essentials and hospitality procurement.
- Marketplace model: supplier onboarding, catalogue, sourcing, fulfilment, delivery-partner dispatch, payments and customer retention.
- Payment intention: use the existing JATA AFTERCALL Paystack merchant/payment arrangement only after authorized account/Till mapping and provider capability are verified.
- Brand promise: **YOUR KITCHEN. OUR SUPPLY.**
- Tagline: **THE KITCHEN NEVER RUNS OUT.**

This repository is standalone. It is not a module, monorepo package, branch, or pull request in `POWERBot-1/Jata-Aftercall`. Any integration with JATA AFTERCALL is via explicitly reviewed external APIs/contracts; no shared codebase assumption.

## Marketplace design

Use familiar marketplace conventions (category discovery, search, product listings, seller profiles, offers, basket, checkout, order tracking, ratings and support) with an original JATA FOODS identity. Do not copy Jumia's logo, trademark, proprietary assets, exact layout, copy, or distinctive visual identity.

## Engineering principles

- WhatsApp-native customer, supplier and driver interactions using the official Meta WhatsApp Business Platform.
- Internal operations tooling may be web-based; customers do not need a website/app to shop.
- Sandbox-first; feature flags OFF by default.
- Server-authoritative catalogue, stock, prices, orders, payment verification and dispatch eligibility.
- Consent, opt-out, audit, idempotency, tenant/security boundaries and human approvals.
- No production messaging, live charges, payouts, supplier commitments, migrations or deployment without explicit owner approval.

See `docs/JATA_FOODS_WHATSAPP_NATIVE_MARKETPLACE_BUILD_ACTIONS.md` for the complete build specification and `docs/BUILD_TRACKER.md` for execution status.
