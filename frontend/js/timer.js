/* =====================================
   TASKFLOW — TIMER CONTROLS
===================================== */

const timerState = {
    activeSession: null,
    pausedSessions: new Map(),
    previousMinutes: 0,
    intervalStartMs: 0,
    monotonicAnchor: 0,
    ready: false,
    busy: false,
    dismissedReminderFor: null,
    historyTask: null,
    historySessions: [],
    editingSessionId: null
};

const TIMER_WARNING_MS = 2 * 60 * 60 * 1000;
const TIMER_RUN_STORAGE_PREFIX = "taskflow_timer_run_v1:";
const timerHistoryDialog = document.getElementById("timerHistoryDialog");
const timerHistoryContent = document.getElementById("timerHistoryContent");

function timerTaskId(session) {
    return String(session?.task_id ?? "");
}

function timerSessionId(session) {
    return String(session?._id || session?.id || "");
}

function currentTimerElapsedMs() {
    if (!timerState.activeSession) return 0;
    return timerState.intervalStartMs + Math.max(0, performance.now() - timerState.monotonicAnchor);
}

function currentTaskElapsedMs() {
    return Math.max(0, timerState.previousMinutes) * 60000 + currentTimerElapsedMs();
}

function pausedTaskElapsedMs(session) {
    const cumulativeMinutes = Number(session?.cumulative_duration_minutes);
    if (Number.isFinite(cumulativeMinutes) && cumulativeMinutes >= 0) {
        return cumulativeMinutes * 60000;
    }
    return Math.max(0, Number(session?.duration_minutes) || 0) * 60000;
}

function getStoredTimerRunMinutes(taskId) {
    if (!taskId) return null;
    try {
        const stored = localStorage.getItem(`${TIMER_RUN_STORAGE_PREFIX}${taskId}`);
        if (stored === null || stored.trim() === "") return null;
        const minutes = Number(stored);
        return Number.isFinite(minutes) && minutes >= 0 ? minutes : null;
    } catch (error) {
        console.error("Unable to read timer run progress:", error);
        return null;
    }
}

function storeTimerRunMinutes(taskId, minutes) {
    if (!taskId) return;
    try {
        localStorage.setItem(`${TIMER_RUN_STORAGE_PREFIX}${taskId}`, String(Math.max(0, Number(minutes) || 0)));
    } catch (error) {
        console.error("Unable to save timer run progress:", error);
    }
}

function clearStoredTimerRun(taskId) {
    if (!taskId) return;
    try {
        localStorage.removeItem(`${TIMER_RUN_STORAGE_PREFIX}${taskId}`);
    } catch (error) {
        console.error("Unable to clear timer run progress:", error);
    }
}

function formatTimerClock(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function timerControlsForTask(task) {
    const id = String(task._id || task.id);
    const active = timerTaskId(timerState.activeSession) === id;
    const paused = timerState.pausedSessions.get(id);
    const blocked = !timerState.ready || timerState.busy || Boolean(timerState.activeSession && !active);
    const elapsed = active
        ? currentTaskElapsedMs()
        : paused
            ? pausedTaskElapsedMs(paused)
            : 0;

    return `
        <div class="timer-controls" data-task-timer="${escapeHTML(id)}">
            <span class="timer-clock" data-timer-clock="${escapeHTML(id)}" aria-label="Current timer run duration">${formatTimerClock(elapsed)}</span>
            ${active
                ? `<button type="button" class="timer-button" data-timer-action="pause" data-task-id="${escapeHTML(id)}" ${!timerState.ready || timerState.busy ? "disabled" : ""}>${icon("pause")} Pause</button>
                   <button type="button" class="timer-button" data-timer-action="stop" data-task-id="${escapeHTML(id)}" ${!timerState.ready || timerState.busy ? "disabled" : ""}>${icon("square")} Stop</button>`
                : `<button type="button" class="timer-button" data-timer-action="${paused ? "resume" : "start"}" data-task-id="${escapeHTML(id)}" ${blocked ? "disabled" : ""}>${icon(paused ? "play" : "play")} ${paused ? "Resume" : "Start"}</button>
                   ${paused ? `<button type="button" class="timer-button" data-timer-action="stop" data-task-id="${escapeHTML(id)}" ${!timerState.ready || timerState.busy ? "disabled" : ""}>${icon("square")} Stop</button>` : ""}`}
            <button type="button" class="timer-history-button" data-timer-action="history" data-task-id="${escapeHTML(id)}">Time entries</button>
        </div>
    `;
}

function renderTimerUI() {
    if (typeof renderTasks === "function") renderTasks();
    paintTimerClock();
}

function paintTimerClock() {
    const taskId = timerTaskId(timerState.activeSession);
    const elapsed = currentTaskElapsedMs();

    document.querySelectorAll("[data-timer-clock]").forEach(clock => {
        const id = clock.dataset.timerClock;
        if (id === taskId) {
            clock.textContent = formatTimerClock(elapsed);
        } else {
            const paused = timerState.pausedSessions.get(id);
            clock.textContent = formatTimerClock(pausedTaskElapsedMs(paused));
        }
    });

    const reminder = document.getElementById("timerReminder");
    const activeSessionId = timerSessionId(timerState.activeSession);
    const shouldRemind = Boolean(activeSessionId)
        && currentTimerElapsedMs() > TIMER_WARNING_MS
        && timerState.dismissedReminderFor !== activeSessionId;
    if (reminder) reminder.hidden = !shouldRemind;
}

function anchorRunningSession(session, serverTime, previousMinutes = 0, currentElapsedMinutes = null) {
    const serverNow = Date.parse(serverTime || new Date().toISOString());
    const startTime = Date.parse(session.start_time);
    const elapsedMinutes = currentElapsedMinutes !== null
        && currentElapsedMinutes !== undefined
        && Number.isFinite(Number(currentElapsedMinutes))
        ? Number(currentElapsedMinutes)
        : Math.max(0, serverNow - startTime) / 60000;

    timerState.activeSession = session;
    timerState.previousMinutes = Number(previousMinutes) || 0;
    timerState.intervalStartMs = Math.max(0, elapsedMinutes * 60000);
    timerState.monotonicAnchor = performance.now();
}

async function recoverActiveTimer(showError = true) {
    try {
        const response = await apiGet("/timer/active");
        timerState.pausedSessions = new Map(
            (Array.isArray(response.paused_sessions) ? response.paused_sessions : []).map(session => {
                const taskId = timerTaskId(session);
                const storedMinutes = getStoredTimerRunMinutes(taskId);
                return [
                    taskId,
                    {
                        ...session,
                        cumulative_duration_minutes: storedMinutes === null
                            ? Number(session.duration_minutes) || 0
                            : storedMinutes
                    }
                ];
            })
        );

        if (response.active_session) {
            const taskId = timerTaskId(response.active_session);
            anchorRunningSession(
                response.active_session,
                response.server_time,
                getStoredTimerRunMinutes(taskId) || 0,
                response.current_elapsed_minutes
            );
        } else {
            timerState.activeSession = null;
            timerState.previousMinutes = 0;
            timerState.intervalStartMs = 0;
        }
    } catch (error) {
        if (showError) showToast(error.message || "Unable to recover the active timer.", "error");
    } finally {
        timerState.ready = true;
        renderTimerUI();
    }
}

function setTimerBusy(busy) {
    timerState.busy = busy;
    renderTimerUI();
}

async function startTaskTimer(taskId) {
    const paused = timerState.pausedSessions.get(taskId);
    setTimerBusy(true);
    try {
        const response = await apiPost("/timer/start", { task_id: taskId });
        if (!response.session) throw new Error("The timer API returned no active session.");

        timerState.pausedSessions.delete(taskId);
        const previousRunMinutes = paused
            ? pausedTaskElapsedMs(paused) / 60000
            : getStoredTimerRunMinutes(taskId) || 0;
        const runMinutes = response.resumed === true ? previousRunMinutes : 0;
        anchorRunningSession(
            response.session,
            response.server_time,
            runMinutes
        );
        storeTimerRunMinutes(taskId, runMinutes);
        timerState.dismissedReminderFor = null;
        showToast(response.resumed ? "Timer resumed." : "Timer started.", "success");
    } catch (error) {
        showToast(error.message || "Unable to start the timer.", "error");
        await recoverActiveTimer(false);
    } finally {
        setTimerBusy(false);
    }
}

async function pauseTaskTimer() {
    const sessionId = timerSessionId(timerState.activeSession);
    if (!sessionId) return;

    setTimerBusy(true);
    try {
        const response = await apiPost("/timer/pause", { session_id: sessionId });
        if (!response.session) throw new Error("The timer API returned no paused session.");
        const previousRunMinutes = Math.max(0, Number(timerState.previousMinutes) || 0);
        const runMinutes = previousRunMinutes
            + Math.max(0, Number(response.session.duration_minutes) || 0);
        const taskId = timerTaskId(response.session);
        timerState.pausedSessions.set(timerTaskId(response.session), {
            ...response.session,
            cumulative_duration_minutes: runMinutes
        });
        storeTimerRunMinutes(taskId, runMinutes);
        timerState.activeSession = null;
        timerState.intervalStartMs = 0;
        timerState.previousMinutes = 0;
        showToast("Timer paused.", "info");
    } catch (error) {
        showToast(error.message || "Unable to pause the timer.", "error");
        await recoverActiveTimer(false);
    } finally {
        setTimerBusy(false);
    }
}

async function stopTaskTimer(taskId) {
    const active = timerTaskId(timerState.activeSession) === taskId
        ? timerState.activeSession
        : timerState.pausedSessions.get(taskId);
    const sessionId = timerSessionId(active);
    if (!sessionId) return;

    const exceeded = active === timerState.activeSession && currentTimerElapsedMs() > TIMER_WARNING_MS;
    setTimerBusy(true);
    try {
        const response = await apiPost("/timer/stop", { session_id: sessionId });
        timerState.pausedSessions.delete(taskId);
        clearStoredTimerRun(taskId);
        if (active === timerState.activeSession) {
            timerState.activeSession = null;
            timerState.intervalStartMs = 0;
            timerState.previousMinutes = 0;
        }
        timerState.dismissedReminderFor = null;
        showToast(
            response.exceeded_two_hours || exceeded
                ? "Timer stopped. This session ran for over two hours."
                : "Timer stopped.",
            response.exceeded_two_hours || exceeded ? "info" : "success"
        );
        if (timerHistoryDialog?.open && timerState.historyTask === taskId) {
            await loadTimerHistory(taskId);
        }
    } catch (error) {
        showToast(error.message || "Unable to stop the timer.", "error");
        await recoverActiveTimer(false);
    } finally {
        setTimerBusy(false);
    }
}

function localDateTimeValue(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return localDate.toISOString().slice(0, 19);
}

function renderTimerHistory() {
    if (!timerHistoryContent) return;
    if (!timerState.historySessions.length) {
        timerHistoryContent.innerHTML = `<p class="column-empty">No time entries for this task yet.</p>`;
        return;
    }

    timerHistoryContent.innerHTML = timerState.historySessions.map(session => {
        const id = timerSessionId(session);
        const isEditing = id === timerState.editingSessionId;
        const canEdit = session.can_edit === true;
        const start = localDateTimeValue(session.start_time);
        const end = localDateTimeValue(session.end_time);
        const duration = Number(session.duration_minutes || session.recorded_duration_minutes || 0);

        return `
            <article class="timer-history-entry">
                <div class="timer-history-entry-head">
                    <strong>${escapeHTML(new Date(session.start_time).toLocaleString())}</strong>
                    <span class="pill ${session.status === "completed" ? "pill-success" : "pill-info"}"><span class="dot"></span>${escapeHTML(session.status || "completed")}</span>
                </div>
                <p>${duration.toFixed(1)} minutes · ${session.task_deleted ? "Deleted task" : escapeHTML(session.task_title || "")}</p>
                ${canEdit ? `
                    <button type="button" class="timer-history-button" data-history-edit="${escapeHTML(id)}">
                        ${icon("pencil")} ${isEditing ? "Editing time" : "Edit time"}
                    </button>
                    <form class="timer-edit-form" data-session-edit-form data-session-id="${escapeHTML(id)}" ${isEditing ? "" : "hidden"}>
                        <label>Start time<input type="datetime-local" step="1" name="start_time" value="${escapeHTML(start)}" required></label>
                        <label>End time<input type="datetime-local" step="1" name="end_time" value="${escapeHTML(end)}" required></label>
                        <p class="form-message" data-edit-message role="alert"></p>
                        <div class="timer-edit-actions">
                            <button type="button" class="btn btn-secondary btn-sm" data-history-cancel>Cancel</button>
                            <button type="submit" class="btn btn-primary btn-sm">Save time</button>
                        </div>
                    </form>
                ` : ""}
            </article>
        `;
    }).join("");
}

async function loadTimerHistory(taskId) {
    timerState.historyTask = taskId;
    timerState.editingSessionId = null;
    if (timerHistoryContent) timerHistoryContent.innerHTML = `<p class="column-empty">Loading time entries...</p>`;
    const response = await apiGet(`/timer/sessions?task_id=${encodeURIComponent(taskId)}&limit=100`);
    if (!Array.isArray(response.sessions)) {
        throw new Error("The timer API returned an unexpected session history.");
    }
    timerState.historySessions = response.sessions;
    renderTimerHistory();
}

async function openTimerHistory(taskId) {
    timerState.historyTask = taskId;
    timerState.historySessions = [];
    timerState.editingSessionId = null;
    if (timerHistoryDialog && !timerHistoryDialog.open) timerHistoryDialog.showModal();
    try {
        await loadTimerHistory(taskId);
    } catch (error) {
        if (timerHistoryContent) {
            timerHistoryContent.innerHTML = `<p class="form-message error" role="alert">${escapeHTML(error.message || "Unable to load time entries.")}</p>`;
        }
    }
}

document.getElementById("taskList")?.addEventListener("click", async event => {
    const button = event.target.closest("[data-timer-action]");
    if (!button) return;

    event.preventDefault();
    event.stopPropagation();
    const action = button.dataset.timerAction;
    const taskId = button.dataset.taskId;

    if (action === "dismiss-reminder") {
        timerState.dismissedReminderFor = timerSessionId(timerState.activeSession);
        paintTimerClock();
        return;
    }
    if (action === "history") {
        await openTimerHistory(taskId);
        return;
    }
    if (action === "start" || action === "resume") {
        await startTaskTimer(taskId);
    } else if (action === "pause") {
        await pauseTaskTimer();
    } else if (action === "stop") {
        await stopTaskTimer(taskId);
    }
});

timerHistoryContent?.addEventListener("click", event => {
    const edit = event.target.closest("[data-history-edit]");
    if (edit) {
        timerState.editingSessionId = edit.dataset.historyEdit;
        renderTimerHistory();
        return;
    }

    if (event.target.closest("[data-history-cancel]")) {
        timerState.editingSessionId = null;
        renderTimerHistory();
    }
});

timerHistoryContent?.addEventListener("submit", async event => {
    const form = event.target.closest("[data-session-edit-form]");
    if (!form) return;
    event.preventDefault();

    const startValue = form.elements.start_time.value;
    const endValue = form.elements.end_time.value;
    const startTime = new Date(startValue);
    const endTime = new Date(endValue);
    const message = form.querySelector("[data-edit-message]");

    if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime()) || endTime <= startTime) {
        showMessage(message, "End time must be after start time.");
        return;
    }

    const submit = form.querySelector('button[type="submit"]');
    setLoading(submit, true);
    try {
        await apiPatch("/timer/edit", {
            session_id: form.dataset.sessionId,
            start_time: startTime.toISOString(),
            end_time: endTime.toISOString()
        });
        showToast("Time entry updated.");
        await loadTimerHistory(timerState.historyTask);
    } catch (error) {
        showMessage(message, error.message || "Unable to update the time entry.");
    } finally {
        setLoading(submit, false);
    }
});

document.getElementById("closeTimerHistory")?.addEventListener("click", () => timerHistoryDialog?.close());
timerHistoryDialog?.addEventListener("click", event => {
    if (event.target === timerHistoryDialog) timerHistoryDialog.close();
});
document.querySelector("#timerReminder [data-timer-action='dismiss-reminder']")?.addEventListener("click", () => {
    timerState.dismissedReminderFor = timerSessionId(timerState.activeSession);
    paintTimerClock();
});

setInterval(paintTimerClock, 1000);
recoverActiveTimer();
