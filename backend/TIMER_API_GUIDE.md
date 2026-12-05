# TaskFlow Timer & Time Tracking API Guide (Task 4)

**Base URL:** `http://localhost:5000/api`
**Authentication:** Every `/api/timer/*` and `/api/tasks/*` endpoint requires a JWT Bearer token in the HTTP header:

```http
Authorization: Bearer <jwt_token>
Content-Type: application/json
```

> **Important Note for Live Testing:** In `frontend/js/config.js`, `DEMO_MODE` defaults to `true`. Set `DEMO_MODE: false` when integrating against the live Express/MongoDB backend, and add an `apiPatch` helper in `frontend/js/api.js` (CORS in `backend/server.js` already permits `PATCH`).

---

## 1. Timer Lifecycle & Core Concepts

### Interval-Based Architecture
Each `TimeSession` document represents **one continuous working interval**. Paused gaps are never stored in any session, so paused time is automatically excluded from all totals.

```text
[Idle] â”€â”€POST /timer/startâ”€â”€â–º [running] â”€â”€POST /timer/pauseâ”€â”€â–º [paused]
                                  â”‚                                â”‚
                         POST /timer/stop                 POST /timer/start (Resume)
                                  â”‚                                â”‚
                                  â–¼                                â–¼
                             [completed]            Finalizes paused -> completed,
                                                    creates NEW running session_id
```

### Critical Frontend Rules
1. **Session ID changes on Resume:** Pausing closes the current interval (`status: "paused"`). Resuming via `POST /api/timer/start` finalizes the paused interval to `"completed"` and creates a **new** `TimeSession` with a **new `_id`**. Always replace your active `session_id` in frontend state with `response.session._id` whenever `/start` succeeds.
2. **`previously_logged_minutes` vs. current uninterrupted interval:** `previously_logged_minutes` returned by `/start` and `/active` is the **cumulative historical logged time on that task** across prior completed/paused intervalsâ€”it is **not** the duration of the current uninterrupted running interval (`current_elapsed_minutes`).
3. **Visible timer behavior:** The clock represents the current start-to-stop run, not the task's lifetime total. Preserve paused intervals when `/start` returns `resumed: true`; reset the clock for a fresh start (`resumed: false`) and after stop. Stopping does not remove recorded time from history or summaries.
4. **Two-hour warning (`exceeded_two_hours`):** Based strictly on the **current uninterrupted running interval** (`> 120` minutes), never cumulative task time. The backend **never** auto-stops long timers; the frontend should show a non-blocking reminder banner.
5. **Edit & Delete restrictions:** Only `status === "completed"` sessions (`can_edit: true`, `can_delete: true`) may be edited or deleted. `running` and `paused` sessions return `409 Conflict`.

---

## 2. Monotonic Live Clock & Refresh Recovery

Always compute the ticking timer display using `performance.now()` (monotonic elapsed time immune to client system clock jumps) anchored to `server_time` and `active_session.start_time`:

```javascript
// Call GET /api/timer/active on page load / dashboard init
async function recoverActiveTimer(token) {
  const res = await fetch("http://localhost:5000/api/timer/active", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) throw new Error("Failed to recover active timer");

  const data = await res.json();
  if (!data.active_session) {
    return { active: null, pausedSessions: data.paused_sessions };
  }

  // Anchor server elapsed ms to monotonic performance.now()
  const serverNowMs = Date.parse(data.server_time);
  const sessionStartMs = Date.parse(data.active_session.start_time);
  const initialIntervalMs = Math.max(0, serverNowMs - sessionStartMs);
  const monotonicAnchorMs = performance.now();

  const previouslyLoggedMinutes = data.previously_logged_minutes || 0;

  // Call inside requestAnimationFrame / setInterval(1000)
  function getDisplayMetrics() {
    const deltaSinceRecoveryMs = performance.now() - monotonicAnchorMs;
    const currentIntervalMinutes = (initialIntervalMs + deltaSinceRecoveryMs) / 60000;
    const totalTaskMinutes = previouslyLoggedMinutes + currentIntervalMinutes;
    const showTwoHourReminder = currentIntervalMinutes > 120;

    return {
      currentIntervalMinutes, // Current uninterrupted running session only
      previouslyLoggedMinutes, // Historical task total before current interval
      totalTaskMinutes,       // Cumulative task display total
      showTwoHourReminder
    };
  }

  return {
    active: data.active_session,
    pausedSessions: data.paused_sessions,
    getDisplayMetrics
  };
}
```

---

## 3. Task `estimated_time` CRUD Usage

`POST /api/tasks` and `PUT /api/tasks/:id` accept an optional `estimated_time` field (finite, non-negative number in **minutes**):
- **Omitted on create:** defaults to `0`.
- **Omitted on update (`PUT`):** preserves the existing stored `estimated_time`.
- **Invalid values** (negative numbers, strings like `"30"`, booleans, `null`, `NaN`): rejected with `400`.
- **Null vs. Zero in summaries:** Legacy tasks stored without `estimated_time` return `estimated_minutes: null` in `/summary/:taskId`. Tasks with `estimated_time: 0` return `estimated_minutes: 0` and `percent_used: null` (avoids division by zero).

---

## 4. Endpoint Reference (All 9 Timer Endpoints)

### Common Error Status Codes
- `401 Unauthorized`: Missing, invalid, or expired JWT (`{ "message": "Not authorized, ..." }`).
- `503 Service Unavailable`: MongoDB disconnected (`{ "message": "Database connection is unavailable" }`).

---

### 1. Start or Resume Timer
- **Method & URL:** `POST http://localhost:5000/api/timer/start`
- **Auth:** Required (`Bearer <token>`)
- **Request Body:**
  ```json
  { "task_id": "67a1f0c2e4b0a123456789ab" }
  ```
- **Success Response (`201 Created`):**
  ```json
  {
    "message": "Timer started",
    "resumed": false,
    "server_time": "2026-12-03T10:00:00.000Z",
    "session": {
      "_id": "67a1f200e4b0a123456789cd",
      "task_id": "67a1f0c2e4b0a123456789ab",
      "user_id": "67a1ef00e4b0a12345678901",
      "start_time": "2026-12-03T10:00:00.000Z",
      "end_time": null,
      "duration_minutes": 0,
      "status": "running"
    },
    "previously_logged_minutes": 0
  }
  ```
- **Error Responses:**
  - `400`: `{ "message": "Valid task_id is required" }`
  - `404`: `{ "message": "Task not found" }` (missing or owned by another user)
  - `409`: `{ "message": "A timer is already running. Pause or stop it before starting another.", "active_session": { ... } }`
- **Status Codes:** `201`, `400`, `401`, `404`, `409`, `503`
- **Frontend Behavior:** Save `session._id` as the active session ID. If `resumed === true`, replace any old paused `session_id` for that task. On `409`, prompt user or sync UI to `active_session`.

---

### 2. Pause Timer
- **Method & URL:** `POST http://localhost:5000/api/timer/pause`
- **Auth:** Required (`Bearer <token>`)
- **Request Body:**
  ```json
  { "session_id": "67a1f200e4b0a123456789cd" }
  ```
- **Success Response (`200 OK`):**
  ```json
  {
    "message": "Timer paused",
    "session": {
      "_id": "67a1f200e4b0a123456789cd",
      "task_id": "67a1f0c2e4b0a123456789ab",
      "start_time": "2026-12-03T10:00:00.000Z",
      "end_time": "2026-12-03T10:20:00.000Z",
      "duration_minutes": 20,
      "status": "paused"
    },
    "task_total_minutes": 20
  }
  ```
- **Error Responses:**
  - `400`: `{ "message": "Valid session_id is required" }`
  - `404`: `{ "message": "Time session not found" }`
  - `409`: `{ "message": "Only a running timer can be paused" }`
- **Status Codes:** `200`, `400`, `401`, `404`, `409`, `503`
- **Frontend Behavior:** Stop the live ticking interval and show the task in a paused state with `task_total_minutes`.

---

### 3. Stop Timer
- **Method & URL:** `POST http://localhost:5000/api/timer/stop`
- **Auth:** Required (`Bearer <token>`)
- **Request Body:**
  ```json
  { "session_id": "67a1f200e4b0a123456789ef" }
  ```
- **Success Response (`200 OK`):**
  ```json
  {
    "message": "Timer stopped",
    "session": {
      "_id": "67a1f200e4b0a123456789ef",
      "task_id": "67a1f0c2e4b0a123456789ab",
      "start_time": "2026-12-03T10:35:00.000Z",
      "end_time": "2026-12-03T11:00:00.000Z",
      "duration_minutes": 25,
      "status": "completed"
    },
    "task_total_minutes": 45,
    "exceeded_two_hours": false
  }
  ```
- **Error Responses:**
  - `400`: `{ "message": "Valid session_id is required" }`
  - `404`: `{ "message": "Time session not found" }`
  - `409`: `{ "message": "Timer is already stopped" }`
- **Status Codes:** `200`, `400`, `401`, `404`, `409`, `503`
- **Frontend Behavior:** Works for both `running` and `paused` sessions (pausing then stopping does **not** add paused time). Clear active/paused state and refresh task totals/history.

---

### 4. Edit Completed Time Entry
- **Method & URL:** `PATCH http://localhost:5000/api/timer/edit`
- **Auth:** Required (`Bearer <token>`)
- **Request Body:**
  ```json
  {
    "session_id": "67a1f200e4b0a123456789ef",
    "start_time": "2026-12-03T09:00:00.000Z",
    "end_time": "2026-12-03T09:45:00.000Z"
  }
  ```
- **Success Response (`200 OK`):**
  ```json
  {
    "message": "Time entry updated",
    "session": {
      "_id": "67a1f200e4b0a123456789ef",
      "task_id": "67a1f0c2e4b0a123456789ab",
      "start_time": "2026-12-03T09:00:00.000Z",
      "end_time": "2026-12-03T09:45:00.000Z",
      "duration_minutes": 45,
      "status": "completed"
    },
    "task_total_minutes": 65
  }
  ```
- **Error Responses:**
  - `400`: `{ "message": "Timestamps cannot be in the future" }` / `{ "message": "end_time must be strictly after start_time" }`
  - `404`: `{ "message": "Time session not found" }`
  - `409`: `{ "message": "Only completed time entries can be edited" }` / `{ "message": "Edited time interval overlaps with an existing time entry" }`
- **Status Codes:** `200`, `400`, `401`, `404`, `409`, `503`
- **Frontend Behavior:** Convert local date/time inputs via `new Date(val).toISOString()`. Duration is always recalculated server-side; client-supplied durations are ignored.

---

### 5. Delete Completed Time Entry
- **Method & URL:** `DELETE http://localhost:5000/api/timer/delete`
- **Auth:** Required (`Bearer <token>`)
- **Request Body or Query Param:** `{ "session_id": "67a1f200e4b0a123456789ef" }` or `?session_id=67a1f200e4b0a123456789ef` (supplying conflicting IDs in both returns `400`)
- **Success Response (`200 OK`):**
  ```json
  {
    "message": "Time entry deleted",
    "deleted_session_id": "67a1f200e4b0a123456789ef",
    "task_id": "67a1f0c2e4b0a123456789ab",
    "task_total_minutes": 20
  }
  ```
- **Error Responses:**
  - `400`: `{ "message": "Conflicting session_id provided in body and query" }`
  - `404`: `{ "message": "Time session not found" }`
  - `409`: `{ "message": "Only completed time entries can be deleted" }`
- **Status Codes:** `200`, `400`, `401`, `404`, `409`, `503`
- **Frontend Behavior:** Show a confirmation modal before calling. Only expose delete button when `session.can_delete === true`. Deleting an entry never deletes the parent task.

---

### 6. Recover Active Timer State
- **Method & URL:** `GET http://localhost:5000/api/timer/active`
- **Auth:** Required (`Bearer <token>`)
- **Success Response (`200 OK`):**
  ```json
  {
    "server_time": "2026-12-03T10:45:00.000Z",
    "active_session": {
      "_id": "67a1f200e4b0a123456789ef",
      "task_id": "67a1f0c2e4b0a123456789ab",
      "start_time": "2026-12-03T10:35:00.000Z",
      "end_time": null,
      "duration_minutes": 0,
      "status": "running"
    },
    "paused_sessions": [],
    "previously_logged_minutes": 20,
    "current_elapsed_minutes": 10,
    "exceeded_two_hours": false
  }
  ```
- **Status Codes:** `200`, `401`, `503`
- **Frontend Behavior:** Call once on dashboard load to restore running/paused state across page refresh, browser closure, or backend restart.

---

### 7. Paginated Session History
- **Method & URL:** `GET http://localhost:5000/api/timer/sessions`
- **Auth:** Required (`Bearer <token>`)
- **Query Parameters (all optional; unexpected keys return `400`):**
  - `task_id`: 24-hex ObjectId
  - `status`: `running` | `paused` | `completed`
  - `page`: integer `>= 1` (default `1`)
  - `limit`: integer `1..100` (default `20`)
  - `from`, `to`: ISO-8601 timestamps (`from <= to`)
- **Success Response (`200 OK`):**
  ```json
  {
    "sessions": [
      {
        "_id": "67a1f200e4b0a123456789ef",
        "task_id": "67a1f0c2e4b0a123456789ab",
        "task_title": "Backend API",
        "task_deleted": false,
        "status": "completed",
        "start_time": "2026-12-03T10:35:00.000Z",
        "end_time": "2026-12-03T11:00:00.000Z",
        "duration_minutes": 25,
        "recorded_duration_minutes": 25,
        "live_elapsed_minutes": 0,
        "can_edit": true,
        "can_delete": true
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total_items": 1,
      "total_pages": 1,
      "has_next_page": false,
      "has_prev_page": false
    },
    "server_time": "2026-12-03T11:05:00.000Z"
  }
  ```
- **Error Responses:** `400` (`Unsupported query parameter` / `Invalid status parameter` / `limit must be an integer between 1 and 100`), `404` (`Task not found`)
- **Status Codes:** `200`, `400`, `401`, `404`, `503`
- **Frontend Behavior:** Show `"Deleted task"` badge if `task_deleted === true`. Enable Edit/Delete buttons strictly from `can_edit` / `can_delete`.

---

### 8. Estimated vs. Actual Task Summary
- **Method & URL:** `GET http://localhost:5000/api/timer/summary/:taskId`
- **Auth:** Required (`Bearer <token>`)
- **Success Response (`200 OK`):**
  ```json
  {
    "task_id": "67a1f0c2e4b0a123456789ab",
    "task_title": "Backend API",
    "estimated_minutes": 60,
    "recorded_minutes": 30.25,
    "running_minutes": 15,
    "actual_minutes": 45.25,
    "remaining_minutes": 14.75,
    "variance_minutes": -14.75,
    "percent_used": 75.41666666666667,
    "completed_session_count": 1,
    "is_running": true,
    "is_paused": true,
    "server_time": "2026-12-03T11:00:00.000Z"
  }
  ```
- **Metric Definitions:**
  - `actual_minutes = recorded_minutes + running_minutes`
  - `remaining_minutes = Math.max(0, estimated_minutes - actual_minutes)` (`null` if `estimated_minutes === null`)
  - `variance_minutes = actual_minutes - estimated_minutes` (positive = over budget, negative = under budget, `null` if `estimated_minutes === null`)
  - `percent_used = estimated_minutes > 0 ? (actual_minutes / estimated_minutes) * 100 : null`
- **Error Responses:** `400` (`Valid taskId is required`), `404` (`Task not found`)
- **Status Codes:** `200`, `400`, `401`, `404`, `503`

---

### 9. Daily and Weekly Summary
- **Method & URL:** `GET http://localhost:5000/api/timer/summary`
- **Auth:** Required (`Bearer <token>`)
- **Query Parameters:**
  - `range`: **required**, `daily` or `weekly` (Mondayâ€“Sunday)
  - `date`: optional `YYYY-MM-DD` (defaults to today in `timezone`)
  - `timezone`: optional valid IANA timezone (defaults to `UTC`; e.g. `Asia/Kolkata`, `America/New_York`)
- **Success Response (`200 OK`):**
  ```json
  {
    "range": "weekly",
    "timezone": "Asia/Kolkata",
    "period_start": "2026-11-29T18:30:00.000Z",
    "period_end": "2026-12-06T18:30:00.000Z",
    "server_time": "2026-12-03T11:00:00.000Z",
    "total_minutes": 45.25,
    "total_sessions": 2,
    "daily_breakdown": [
      { "date": "2026-11-30", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 },
      { "date": "2026-12-01", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 },
      { "date": "2026-12-02", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 },
      { "date": "2026-12-03", "recorded_minutes": 30.25, "running_minutes": 15, "total_minutes": 45.25 },
      { "date": "2026-12-04", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 },
      { "date": "2026-12-05", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 },
      { "date": "2026-12-06", "recorded_minutes": 0, "running_minutes": 0, "total_minutes": 0 }
    ],
    "by_task": [
      {
        "task_id": "67a1f0c2e4b0a123456789ab",
        "task_title": "Backend API",
        "task_deleted": false,
        "estimated_minutes": 60,
        "estimate_scope": "lifetime_task_estimate",
        "actual_minutes_in_period": 45.25,
        "session_count": 2
      }
    ]
  }
  ```
- **Error Responses:** `400` (`Invalid range parameter` / `Invalid date parameter` / `Invalid IANA timezone`)
- **Status Codes:** `200`, `400`, `401`, `503`
- **Frontend Behavior:** Pass `Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"` so midnight/DST splits align with the user's local calendar. Note `actual_minutes_in_period` covers only the selected day/week whereas `estimated_minutes` is the lifetime task estimate.

---

## 5. Team Member Responsibilities

- **Purnima (Timer Controls & Editing UI):**
  - Implement Start, Pause, Resume, and Stop buttons wired to `/timer/start`, `/timer/pause`, and `/timer/stop`.
  - Implement the monotonic live clock (`server_time` + `performance.now()`) and startup refresh recovery (`GET /timer/active`).
  - Surface a non-blocking long-running reminder when `exceeded_two_hours === true`.
  - Build the session log & time-entry edit form using `GET /timer/sessions` and `PATCH /timer/edit` (updating `session_id` on every resume).
- **Payal (Summaries, Visuals & Delete Modal):**
  - Build the daily/weekly analytics page using `GET /timer/summary?range=daily|weekly&timezone=...`.
  - Build Estimated vs. Actual progress visuals using `GET /timer/summary/:taskId` (handling `estimated_minutes: null` and `0` cleanly).
  - Build the delete confirmation modal wired to `DELETE /timer/delete` (`can_delete === true` only).
- **Anugraha (QA & Verification):**
  - Run automated backend tests (`node --test backend/tests/timer.test.js backend/tests/runtime.smoke.test.js`) and isolated live integration tests (`backend/tests/live.integration.test.js`).
  - Import and run `backend/testing/TaskFlow-Timer-API.postman_collection.json` against an isolated local test database.
  - Test negative cases (`400`, `401`, `404`, `409`, `503`), page-refresh recovery, and file any defects in `docs/bug-report.md` and `docs/test-cases.md`.
- **Riya (Database & PR Review):**
  - Review `estimated_time` sync in `backend/models/Task.js` / `taskController.js` and `backend/models/TimeSession.js` (`autoIndex: false`).
  - Run the duplicate-running audit and deploy the 3 `timesessions` indexes to the shared database (see Section 6 below).
  - Review and merge PR from `feature/timer-api`.

---

## 6. Database Integration & Index Deployment Handoff (for Riya)

> **Status:** The 3 proposed `TimeSession` indexes were tested on an isolated local database (`taskflow_timer_test_*`) and have **NOT** been applied to the shared database. `autoIndex: false` is set on `backend/models/TimeSession.js` to prevent accidental index builds on startup.

1. **Pre-flight duplicate audit (read-only on shared DB):**
   ```js
   db.timesessions.aggregate([
     { $match: { status: "running" } },
     { $group: { _id: "$user_id", count: { $sum: 1 }, sessionIds: { $push: "$_id" } } },
     { $match: { count: { $gt: 1 } } }
   ]);
   ```
   Resolve any duplicate `"running"` records manually before creating the unique index.
2. **Create indexes explicitly:**
   ```js
   db.timesessions.createIndex(
     { user_id: 1 },
     { name: "uniq_running_timer_per_user", unique: true, partialFilterExpression: { status: "running" } }
   );
   db.timesessions.createIndex(
     { user_id: 1, task_id: 1, status: 1 },
     { name: "idx_user_task_status" }
   );
   db.timesessions.createIndex(
     { user_id: 1, start_time: -1 },
     { name: "idx_user_start_desc" }
   );
   ```
3. **Verify:** Run `db.timesessions.getIndexes()` and confirm all 3 names and `partialFilterExpression: { status: "running" }`.
4. **Remaining known limitations:** Multi-instance `PATCH /api/timer/edit` overlap races, standalone non-replica-set two-step resume atomicity, `DELETE /api/tasks/:id` vs. `/timer/start` races, and unapproved task deletion policy (recommended: preserve completed time history and block deleting tasks with `running` or `paused` timers).
