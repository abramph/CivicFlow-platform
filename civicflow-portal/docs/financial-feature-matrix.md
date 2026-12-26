# Financial Feature Matrix — by organization type

Product decision from the owner (APH Technologies LLC), recorded 2026-12-18.
This page is the reference for which money features each organization type
gets. Documentation, marketing copy, onboarding text and demo scripts should
follow it. The server enforces the Giving rule from the organization's stored type
(`src/lib/organization-modules.ts`, `src/lib/giving/module.ts`); onboarding
creates no dues category for a church. Organizations of another type that
already hold giving records keep read and correction access to that history
and can create nothing new.

## The rule in one paragraph

**Giving is for churches only.** Giving means ongoing voluntary church
contributions: tithes, offerings, general, building fund, missions,
benevolence, special collections and custom contribution categories (the code
calls these funds and contribution programs), one-time and recurring gifts,
offline gifts, each person's giving history, contribution receipts, annual
giving statements and church financial reports. **Fundraising is separate.**
Fundraising means defined campaigns and projects (campaigns, payment links,
event payments) and is available to every organization type.

## Matrix

Values: **On** — available to the type. **Off** — not available to the type.
**Off by default** — available, but the organization must set it up
deliberately. **Not yet approved** — built or partly built, but not approved
for activation; do not advertise it.

| Organization type | Giving | Recurring contributions | Contribution receipts | Annual giving statements | Membership dues | Assessments | Fundraising | Event payments | Volunteer buyouts | Financial reporting |
|---|---|---|---|---|---|---|---|---|---|---|
| **Church** (`CHURCH`) | On | On | On | On ¹ | Off by default ² | Off | On | On | Off | On |
| **Union** (`UNION`) | Off | Off | Off | Off | On | On ³ | On | On | Off | On |
| **PTA / PTO** (`PTA`) | Off | Off | Off | Off | On | Off | On | On | Not yet approved ⁴ | On |
| **Community** (`COMMUNITY`) | Off | Off | Off | Off | On | Off | On | On | Off | On |
| **HOA** (`HOA`) | Off | Off | Off | Off | On ⁵ | On ⁵ | On | On | Off | On |

¹ Always described as **subject to professional tax review**. Never call a
statement or receipt "tax-compliant", and Unestra certifies nothing about tax
treatment.

² Traditional membership dues are not switched on for a church. A church may
set dues up deliberately. Church contributions are never described as dues,
outstanding balances, delinquent or mandatory.

³ "Applicable assessments" — union assessments run on the same dues engine.

⁴ Volunteer buyouts are currently off and wait for a separate activation
approval. Until then they are not listed as an available feature anywhere.
(The PTA volunteer-hours "assessment" postings belong to this feature, which
is why the PTA Assessments column reads Off.)

⁵ HOA uses the same dues engine as Community; its interface labels dues as
"Assessments" (recurring and special assessments).

### Finer categories (run under Community)

`Organization.category` refines labels and presets but does not change the
experience engine. These categories all run under the **Community** type and
take the Community row above — no Giving module:

Cultural, Alumni, Professional association, Civic association, Fraternal,
Club, Nonprofit, Other.

Church / Religious organization (`CHURCH_RELIGIOUS`) runs under the Church
type; PTA / PTO, Union and HOA categories run under their own types.

### Wording rules that go with the matrix

- Fundraising payments are never called tax-deductible.
- Fundraising and event payers get a payment confirmation, not a
  "contribution receipt" or a giving statement.
- Church giving is voluntary: no "dues", "balance", "owed", "overdue" or
  "delinquent" wording for contributions. Pledges are an expression of intent,
  not a debt.
- Unestra has **no free plan**. Every organization gets a trial, then a paid
  plan. If a renewal payment fails there are 7 days of grace, then
  subscription access is suspended; the organization's records are kept and
  paying restores access.

## Needs a product decision

1. **Nonprofits under Community that want donations.** A nonprofit, cultural
   or alumni organization may want to take ongoing donations. Today the rule
   gives them Fundraising (campaigns, payment links) only. Decide whether that
   is enough, or whether a non-church donation option should exist and what
   it is called (it must not be called Giving).
2. **Does HOA count as a community association?** The decision names
   community associations; Unestra has separate `COMMUNITY` and `HOA` types.
   This matrix treats HOA like Community (dues shown as Assessments). Confirm.
3. **Can a church turn dues on?** The decision says dues are off by default
   and a church may set them up deliberately. Decide whether that is a
   self-service setting, a support-assisted switch, or not offered at launch,
   and what the member-facing wording is so dues are never confused with
   giving.
4. **Assessments for PTA and Community.** Unions have "applicable
   assessments" and HOAs call dues assessments. Decide whether PTA and
   Community organizations may create special assessments (the dues engine
   can do it today).
5. **Receipts for fundraising.** Campaign payments are stored as
   `Contribution` rows in code and can produce a `ContributionReceipt`. Decide
   the receipt wording for non-church fundraising so it is a payment
   confirmation, never a contribution receipt or tax document.
6. **Existing non-church organizations with Giving turned on.** Any
   Community/PTA/Union/HOA organization (including demo data) that already has
   `contributionsEnabled` on needs a migration decision: hide, convert to
   fundraising, or leave historical records read-only.
7. **Category presets.** The category presets in code still offer
   "Contributions" giving terminology to every category. Decide whether non-
   church categories should get any giving terminology at all.
8. **Volunteer buyouts activation** for PTA — waiting on its separate
   approval.

## Related documents

- `docs/core-contributions-giving.md` — Giving module design (church only).
- `docs/vertical-capability-matrix.md` — navigation, terminology, access.
- `docs/unestra-cloud-pricing-architecture.md` — plans and prices.
- `docs/entitlements.md` — trial, paid plans, grace and suspension.
- `docs/pta-volunteer-hours.md` — volunteer buyouts (not yet approved).
