# Test Cases

**Test accounts**
- Admin: admin@test.com / password123
- User: john@test.com / password123

**App address:** http://localhost:3000 (To be changed later)

| Test ID | Feature | Steps | Expected Result | Actual Result | Status |
|---------|---------|-------|-----------------|---------------|--------|
| TC-01 | Login | 1. Open the app<br>2. Enter john@test.com and password123<br>3. Click Login | You reach the task page | | Not run |
| TC-02 | Login | 1. Open the app<br>2. Enter john@test.com and a wrong password<br>3. Click Login | Error message, you are not logged in | | Not run |
| TC-03 | Add Task | 1. Log in as john@test.com<br>2. Click "Add Task"<br>3. Type "Buy milk" and save | "Buy milk" appears in the task list | | Not run |
| TC-04 | Delete Task | 1. Log in as john@test.com<br>2. Click delete on any task | The task is removed from the list | | Not run |
| TC-05 | Filter Tasks | 1. Log in as john@test.com<br>2. Make sure you have tasks with different statuses (pending, in-progress, completed)<br>3. Choose a status in the filter, for example "Completed" | Only tasks with that status are shown | | Not run |
| TC-06 | Role Access | 1. Log in as john@test.com<br>2. In the address bar, type localhost:3000/admin and press Enter | Access denied | | Not run |
| TC-07 | Role Access | 1. Log in as admin@test.com<br>2. In the address bar, type localhost:3000/admin and press Enter | The admin page opens | | Not run |

## Task 4 – Task Timer & Time Tracking System

Branch: `feature/testing-timer`
Test accounts: admin@test.com / john@test.com (password123)
Status values: Pass / Fail / Not Run. Fill "Actual Result" while testing.

| Test ID | Feature | Steps | Expected Result | Actual Result | Status |
|---|---|---|---|---|---|
| **Start / Pause / Stop** | | | | | |
| TM-01 | Start timer | Open a task, click Start | Timer begins ticking from 00:00:00; a TimeSession is created with start_time | API: POST /timer/start returned 200/201, session created with start_time. UI not tested yet| Not Run |
| TM-02 | Pause timer | Start, wait 10s, click Pause | Clock freezes; elapsed time is kept |API: POST /timer/pause returned 200. UI not tested yet | Not Run |
| TM-03 | Resume timer | Pause, wait 10s, click Resume | Clock continues from the paused value; paused gap is NOT counted |API: resume returned 200/201 and created a new session. UI not tested yet | Not Run |
| TM-04 | Stop timer | Start, wait ~1 min, click Stop | Timer stops; end_time and duration_minutes saved; total time shown on task |API: POST /timer/stop returned 200, end_time and duration_minutes saved. UI not tested yet | Not Run |
| TM-05 | Very short session | Start and stop within 5 seconds | No crash; duration saved as 0 (or discarded) consistently | | Not Run |
| TM-06 | Multiple sessions per task | Run and stop a task twice | Task total = sum of both sessions; both appear in history | | Not Run |
| TM-07 | Only one running timer | Start timer on Task A, then try Start on Task B | Blocked with a message, or A is stopped first (as team decided) | | Not Run |
| TM-08 | Double click Start | Click Start twice quickly | Only one session created | | Not Run |
| TM-09 | Stop with nothing running | Call /stop with no active timer (via UI or Postman) | Clear error, no crash, no bad record | Postman: repeated POST /timer/stop returned 409, no crash| Pass |
| **Page refresh / persistence** | | | | | |
| TM-10 | Refresh while running | Start, wait 30s, press F5 | Timer still running; shows ~30s+ elapsed (not reset to 0) |  API: GET /timer/active returned the running session. UI refresh not tested yet| Not Run |
| TM-11 | Refresh while paused | Pause, press F5 | Timer stays paused with the same elapsed time | | Not Run |
| TM-12 | Close and reopen tab | Start, close tab, wait 1 min, reopen app | Elapsed time includes the closed period (server timestamps) | | Not Run |
| TM-13 | Logout and login again | Start, logout, login | Running timer still present and correct | | Not Run |
| TM-14 | Time accuracy | Compare displayed time with a phone stopwatch over 2 min | Difference is at most 1–2 seconds | | Not Run |
| TM-15 | Change device clock | Start timer, change system clock by +1 hour | Duration still based on server time, not wrong | | Not Run |
| **Edit time** | | | | | |
| TM-16 | Edit time (valid) | Open a saved entry, change duration to 45 min, save | New value saved and shown in task total and summary | | Not Run |
| TM-17 | Edit with negative value | Enter -5 | Rejected with validation message | | Not Run |
| TM-18 | Edit with zero / blank | Enter 0 or leave empty | Rejected or handled with a clear message | | Not Run |
| TM-19 | Edit with text | Enter "abc" | Rejected, no server error | | Not Run |
| TM-20 | Edit with huge value | Enter 99999 | Rejected or capped per rules; no overflow | | Not Run |
| TM-21 | Cancel edit | Open edit UI, change value, click Cancel | Original value unchanged | | Not Run |
| TM-22 | Edit while timer running | Edit an entry of a task with an active timer | No conflict; running timer unaffected | | Not Run |
| TM-23 | Edit other user's entry | Login as john, try to edit admin's entry (API) | 403/404, not allowed | | Not Run |
| **Delete confirmation** | | | | | |
| TM-24 | Delete shows modal | Click Delete on a time entry | Confirmation modal appears; nothing deleted yet | | Not Run |
| TM-25 | Confirm delete | Click Confirm in modal | Entry removed; task total and summary update | | Not Run |
| TM-26 | Cancel delete | Click Cancel / close (X) / click outside modal | Entry stays; totals unchanged | | Not Run |
| TM-27 | Delete running session | Try deleting a session still running | Blocked or timer stopped first; no orphan state | | Not Run |
| TM-28 | Delete other user's entry | Login as john, delete admin's entry (API) | 403/404, not allowed | | Not Run |
| TM-29 | Delete then refresh | Delete an entry, press F5 | Entry stays deleted | | Not Run |
| **2-hour reminder** | | | | | |
| TM-30 | Alert after 2 hours | Run timer past 2h (set test threshold lower or edit start_time in DB) | Visual reminder/alert appears | | Not Run |
| TM-31 | Alert not repeated endlessly | Dismiss alert | It doesn't spam again every second | | Not Run |
| TM-32 | Alert after refresh | Timer already >2h, refresh page | Alert still shown appropriately | | Not Run |
| **Summary & estimates** | | | | | |
| TM-33 | Set estimated time | Create/edit task with estimated_time = 60 | Saved and shown on task | | Not Run |
| TM-34 | Estimated vs Actual | Task est. 60, actual 35 | Comparison visual shows 35 of 60 correctly | | Not Run |
| TM-35 | Over estimate | Task est. 30, actual 50 | Visual clearly shows overrun | | Not Run |
| TM-36 | No estimate set | Task without estimated_time | No crash / NaN; shows "Not set" or similar | | Not Run |
| TM-37 | Daily summary | Log sessions today | Today's total equals sum of sessions | | Not Run |
| TM-38 | Weekly summary | Log sessions over several days | Weekly total and per-day breakdown correct | | Not Run |
| TM-39 | Empty summary | New user with no sessions | Friendly empty state, no errors | | Not Run |
| TM-40 | Session across midnight | Run a session over 12:00 AM | Time counted consistently (document how) | | Not Run |
| **Security / data isolation** | | | | | |
| TM-41 | User separation | Login as john | Sees only own sessions and totals | | Not Run |
| TM-42 | Not logged in | Open timer API/summary without login | Redirect or 401 | | Not Run |
| TM-43 | Existing features intact | Create, edit, complete, delete tasks as before | Old To-Do features still work after timer merge | | Not Run |
| TM-44 | Task deleted with sessions | Delete a task that has sessions | Handled cleanly (sessions removed or kept, no crash) | | Not Run |
| TM-45 | Negative estimated_time | POST /tasks with estimated_time = -5 | 400 with validation message | Postman: 400, "estimated_time must be a finite, non-negative number" | Pass |
| TM-46 | Update title only | PUT /tasks/:id with only the title | 200, estimated_time unchanged | Postman: 200, estimated_time kept | Pass |
| TM-47 | Pause already paused timer | POST /timer/pause twice | 409 | Postman: second pause returned 409 | Pass |
| TM-48 | Duplicate start | POST /timer/start while a timer is running | 409 | Postman: second start returned 409 | Pass |