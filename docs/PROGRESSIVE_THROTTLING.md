# Progressive Request Throttling

Progressive throttling adds a **plan-specific, feature-specific cooldown** on top of the existing daily/monthly usage quotas. It is intentionally separate from quota enforcement: either check can reject a request, and neither replaces the other.

## 1. Tables

### `plan_throttle_settings`

One row per `(plan_id, feature)`.

| Column | Meaning |
|---|---|
| `id` | Primary key |
| `plan_id` | FK to `plans` (cascade on delete) |
| `feature` | Feature name, e.g. `ai_request` |
| `enabled` | Whether progressive throttling is active for this plan/feature |
| `strategy` | `progressive` |
| `reset_policy` | `idle` (or `none`) |
| `base_delay_seconds` | First cooldown |
| `multiplier` | Progressive multiplier |
| `max_delay_seconds` | Cooldown ceiling |
| `reset_after_seconds` | Idle interval that resets the effective streak |
| `created_at`, `updated_at` | Timestamps |

Unique constraint: `(plan_id, feature)` (`uq_plan_throttle_plan_feature`).

A missing row means throttling is **not configured** for that feature and is treated as disabled. Quotas still apply.

### `user_throttle_states`

One row per `(user_id, feature)`.

| Column | Meaning |
|---|---|
| `id` | Primary key |
| `user_id` | FK to `users` (cascade on delete) |
| `feature` | Feature name |
| `consecutive_successes` | Current successful billable-request streak |
| `last_successful_request_at` | Time of the last successful billable request |
| `next_allowed_at` | Earliest time the next request may be accepted |
| `created_at`, `updated_at` | Timestamps |

Unique constraint: `(user_id, feature)` (`uq_user_throttle_user_feature`).

Plan rules are **never duplicated** in this table. It stores only the user's current position under those rules.

## 2. FREE baseline

Seeded by `002-default-plans` and the dedicated `004-default-throttle-settings` seeder:

| Setting | Value |
|---|---:|
| strategy | `progressive` |
| reset_policy | `idle` |
| base_delay_seconds | 60 |
| multiplier | 2 |
| max_delay_seconds | 960 |
| reset_after_seconds | 3600 |
| enabled | true |

The FREE baseline is seeded for `ai_request`, `image_generation`, `file_export`, and `api_call`.

`002-default-plans` applies it automatically. To reapply only the throttle rows:

```bash
cd backend
npm run seed:throttle
```

## 3. Cooldown formula

```text
cooldownSeconds = min(
  baseDelaySeconds * multiplier^(newStreak - 1),
  maxDelaySeconds
)
```

`newStreak = effectiveStreak + 1`, calculated only after a billable operation succeeds.

For the FREE plan:

| Successful request | New streak | Cooldown |
|---|---:|---:|
| 1 | 1 | 60 s |
| 2 | 2 | 120 s |
| 3 | 3 | 240 s |
| 4 | 4 | 480 s |
| 5 | 5 | 960 s |
| 6+ | 6+ | 960 s |

All values come from `plan_throttle_settings`; nothing is hardcoded in the service. Fractional results are rounded **up** to whole seconds so a multiplier can never shorten the configured delay.

## 4. Request flow

The billable seam in this codebase is `usageService.consumeUsage`, which is called at successful completion of a billable operation.

1. Authenticate the user (`requireAuth` / `requireActiveUser`).
2. Resolve the user from `req.profile` — never from a client-supplied id.
3. Resolve the active subscription and plan (`subscription.service`).
4. Resolve the feature entitlement. An unavailable feature fails before throttling.
5. Load `plan_throttle_settings` for `(plan.id, feature)`.
6. If no row or `enabled = false`, skip throttling and continue to quotas.
7. Create the `usage_logs` idempotency row.
8. Initialize the `user_throttle_states` row safely and lock it with `SELECT … FOR UPDATE`.
9. If `next_allowed_at > now`, throw `429 PROGRESSIVE_THROTTLE_ACTIVE` with `nextAllowedAt` and `retryAfterSeconds`.
10. If the cooldown expired, evaluate the idle policy.
11. If `reset_policy = idle` and `now - last_successful_request_at >= reset_after_seconds`, use an effective streak of `0`.
12. Lock and check the daily/monthly/lifetime quota counters.
13. Increment the counters.
14. Increment the effective streak, calculate the new cooldown, and update `consecutive_successes`, `last_successful_request_at`, and `next_allowed_at`.
15. Commit the transaction.

Steps 7–14 are one database transaction. A quota rejection rolls back the throttle update, so a failed request cannot advance the streak. A throttle rejection rolls back the idempotency row, so it consumes no quota.

## 5. Idle reset

`reset_policy = idle` is applied lazily during the next eligible request; no cron is required.

- Compare `now` with `last_successful_request_at`.
- If the difference is **greater than or equal to** `reset_after_seconds`, the effective streak becomes `0`.
- The next successful request then becomes streak `1` and gets the base cooldown.
- An **unexpired `next_allowed_at` is checked first**, so idle reset can never bypass an active cooldown.
- Daily/monthly quota rollover never touches `user_throttle_states`.

Example with the FREE plan:

- Existing state: streak `5`, last success `10:00`, `next_allowed_at = 10:16`.
- At `11:00`, the cooldown has expired and idle duration is `3600 s`.
- Effective streak = `0`; the next success sets streak `1` and a `60 s` cooldown.

## 6. Blocked request behaviour

When `next_allowed_at > now`:

```json
{
  "success": false,
  "message": "Progressive throttle is active for ai_request. Try again in 42 seconds.",
  "error": {
    "code": "PROGRESSIVE_THROTTLE_ACTIVE",
    "message": "Progressive throttle is active for ai_request. Try again in 42 seconds.",
    "details": {
      "feature": "ai_request",
      "plan": { "code": "FREE", "name": "Free" },
      "nextAllowedAt": "2026-11-21T10:00:42.000Z",
      "retryAfterSeconds": 42,
      "consecutiveSuccesses": 1
    }
  }
}
```

HTTP status is `429` and the response also sets `Retry-After: 42`.

A blocked attempt:

- does not consume daily or monthly quota,
- does not increment the streak,
- does not update `last_successful_request_at`,
- does not extend `next_allowed_at`.

Repeated blocked attempts return the existing cooldown information.

## 7. Concurrency and idempotency

- `user_throttle_states` has a unique `(user_id, feature)` constraint.
- State rows are created with `INSERT … ON DUPLICATE KEY UPDATE id = id`, then read with `SELECT … FOR UPDATE`. Concurrent first requests serialize on the unique index.
- The cooldown check, quota consumption, and streak update happen under the same state-row lock.
- `usage_logs` already has a unique `(user_id, request_key)` idempotency guard. The log row is inserted **before** the throttle check, so a replay of a successful request returns the original result even while the cooldown it created is active. A replay never charges quota or advances the streak again.
- Lock order is consistent: `usage_logs` idempotency row → `user_throttle_states` → `usage_windows` → `usage_counters`.
- No lock is held across external AI/API calls. `consumeUsage` is called at completion and only locks for the short quota/state transaction.

For long-running operations, use `usageService.consumeAfterOperation`:

1. **Reservation/preflight** — `throttleService.assertAvailable` fails fast if a cooldown is already active.
2. **Execute** — run the external operation with no database transaction or row lock held.
3. **Finalize** — `consumeUsage` re-checks everything atomically, charges quota, and advances the streak.

If the operation fails, nothing was charged or advanced. A concurrent second request may perform wasted external work, but the finalization transaction guarantees only one request can advance the streak.

## 8. API

- `POST /api/v1/usage/consume` — existing billable seam; now enforces progressive throttling.
- `GET /api/v1/usage/:feature/throttle` — read-only throttle status for the authenticated user.

`GET /usage/ai_request/throttle` returns the current effective streak, whether the cooldown is active, `nextAllowedAt`, and `retryAfterSeconds`. It never creates a state row and never locks.

## 9. Separation from quotas

| Responsibility | Source |
|---|---|
| Daily/monthly/lifetime consumed quota | `usage_counters` |
| Usage history / audit | `usage_logs` |
| Throttle rules | `plan_throttle_settings` |
| User throttle state | `user_throttle_states` |

A user can have quota remaining and still be blocked by a cooldown. A user can have no cooldown and still be blocked by exhausted quota. Disabling throttling does **not** disable quota enforcement.

## 10. Tests

- `src/tests/throttle.calculation.test.js` — pure formula, cap, custom multiplier, invalid config.
- `src/tests/throttle.test.js` — ladder, 429 contract, blocked-request invariants, idle reset, idle-vs-active-cooldown ordering, quota rollover, per-user/feature/plan isolation, disabled throttling, quota rejection, concurrency, idempotency.

Run:

```bash
cd backend
npm test
```
