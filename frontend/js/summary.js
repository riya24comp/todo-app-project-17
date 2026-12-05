/* =====================================
   TASKFLOW — TIME SUMMARY
===================================== */

(() => {
    const state = {
        range: "daily",
        date: todayISO(),
        requestId: 0,
        summary: null,
        entries: [],
        pagination: null,
        pendingDelete: null,
        deleteOpener: null,
        loadingMore: false,
        deleting: false
    };

    const dateInput = document.getElementById("summaryDate");
    const summaryError = document.getElementById("summaryError");
    const summaryErrorText = document.getElementById("summaryErrorText");
    const summaryStatus = document.getElementById("summaryStatus");
    const deleteModal = document.getElementById("deleteModal");
    const deleteDialog = deleteModal.querySelector('[role="dialog"]');
    const deleteError = document.getElementById("deleteError");
    const deleteButton = document.getElementById("confirmDelete");
    const loadMoreButton = document.getElementById("loadMoreEntries");

    function escapeHTML(value) {
        return String(value ?? "").replace(/[&<>"']/g, character => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        })[character]);
    }

    function formatMinutes(value) {
        const minutes = Number(value);
        if (!Number.isFinite(minutes) || minutes < 0) return "—";
        const totalMinutes = Math.round(minutes);
        const hours = Math.floor(totalMinutes / 60);
        const remainder = totalMinutes % 60;
        if (!hours) return `${remainder}m`;
        if (!remainder) return `${hours}h`;
        return `${hours}h ${remainder}m`;
    }

    function formatDate(value, options = {}) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "Unknown date";
        return date.toLocaleDateString(undefined, options);
    }

    function formatDateTime(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "Unknown time";
        return date.toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit"
        });
    }

    function getTimezone() {
        try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        } catch (error) {
            return "UTC";
        }
    }

    function setBusy(isBusy) {
        document.querySelector(".summary-stats").setAttribute("aria-busy", String(isBusy));
        document.getElementById("activityChart").setAttribute("aria-busy", String(isBusy));
        document.getElementById("comparisonList").setAttribute("aria-busy", String(isBusy));
        document.getElementById("entriesList").setAttribute("aria-busy", String(isBusy));
        document.getElementById("refreshSummary").disabled = isBusy;
    }

    function setError(message) {
        summaryErrorText.textContent = message;
        summaryError.hidden = !message;
        if (message) {
            document.getElementById("activityChart").innerHTML =
                '<p class="summary-placeholder">Activity could not be loaded.</p>';
            document.getElementById("comparisonList").innerHTML =
                '<p class="summary-placeholder">Task comparisons could not be loaded.</p>';
            document.getElementById("entriesList").innerHTML =
                '<p class="summary-placeholder">Time entries could not be loaded.</p>';
            loadMoreButton.hidden = true;
        }
    }

    function updateRangeControls() {
        document.querySelectorAll("[data-range]").forEach(button => {
            const isActive = button.dataset.range === state.range;
            button.classList.toggle("is-active", isActive);
            button.setAttribute("aria-pressed", String(isActive));
        });
    }

    function renderPeriod(summary) {
        const start = new Date(summary.period_start);
        const end = new Date(summary.period_end);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            document.getElementById("summaryPeriod").textContent = "Selected period";
            return;
        }

        if (state.range === "daily") {
            document.getElementById("summaryPeriod").textContent =
                formatDate(start, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
            return;
        }

        const lastDay = new Date(end.getTime() - 1);
        const startText = formatDate(start, { month: "short", day: "numeric" });
        const endText = formatDate(lastDay, { month: "short", day: "numeric", year: "numeric" });
        document.getElementById("summaryPeriod").textContent = `${startText} – ${endText}`;
    }

    function renderStats(summary, taskDetails) {
        const hasTasks = taskDetails.length > 0;
        const estimates = taskDetails
            .map(task => task.estimated_minutes)
            .filter(value => value !== null && value !== undefined && Number.isFinite(Number(value)))
            .map(Number);
        const hasMissingEstimates = estimates.length !== taskDetails.length;
        const estimatedTotal = estimates.reduce((total, value) => total + value, 0);
        const lifetimeActual = taskDetails.reduce((total, task) => {
            const actual = Number(task.actual_minutes);
            return total + (Number.isFinite(actual) && actual >= 0 ? actual : 0);
        }, 0);

        document.getElementById("periodTotal").textContent = formatMinutes(summary.total_minutes);
        document.getElementById("periodTotalNote").textContent =
            `${state.range === "daily" ? "Daily" : "Weekly"} tracked time`;
        document.getElementById("estimateTotal").textContent =
            estimates.length ? formatMinutes(estimatedTotal) : (hasTasks ? "Not set" : "—");
        document.getElementById("estimateNote").textContent = hasMissingEstimates
            ? "Some task estimates are missing"
            : "For tasks with activity";

        const differenceElement = document.getElementById("estimateDifference");
        const differenceNote = document.getElementById("differenceNote");
        if (!hasTasks || !estimates.length || hasMissingEstimates) {
            differenceElement.textContent = "—";
            differenceNote.textContent = hasTasks ? "Some tasks have no estimate" : "No tasks tracked";
        } else {
            const difference = lifetimeActual - estimatedTotal;
            differenceElement.textContent = difference === 0
                ? "On estimate"
                : `${formatMinutes(Math.abs(difference))} ${difference > 0 ? "over" : "under"}`;
            differenceNote.textContent = "Lifetime actual vs. estimates";
        }

        document.getElementById("sessionCount").textContent =
            String(Math.max(0, Number(summary.total_sessions) || 0));
        document.getElementById("trackedTaskCount").textContent =
            `${taskDetails.length} ${taskDetails.length === 1 ? "task" : "tasks"} tracked`;
    }

    function renderActivity(summary) {
        const chart = document.getElementById("activityChart");
        const days = Array.isArray(summary.daily_breakdown) ? summary.daily_breakdown : [];

        if (!days.length) {
            chart.innerHTML = '<p class="summary-placeholder">No activity for this period.</p>';
            return;
        }

        const maxMinutes = Math.max(1, ...days.map(day => Number(day.total_minutes) || 0));
        chart.innerHTML = days.map(day => {
            const total = Math.max(0, Number(day.total_minutes) || 0);
            const recorded = Math.max(0, Number(day.recorded_minutes) || 0);
            const running = Math.max(0, Number(day.running_minutes) || 0);
            const recordedWidth = Math.min(100, recorded / maxMinutes * 100);
            const runningWidth = Math.min(100 - recordedWidth, running / maxMinutes * 100);
            const dayDate = new Date(`${day.date}T12:00:00`);
            const label = Number.isNaN(dayDate.getTime())
                ? day.date
                : dayDate.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

            return `<div class="summary-chart-row">
                <span class="summary-chart-label">${escapeHTML(label)}</span>
                <div class="summary-chart-track" role="img"
                    aria-label="${escapeHTML(label)}: ${escapeHTML(formatMinutes(total))} total">
                    <span class="summary-chart-segment summary-chart-recorded" style="width:${recordedWidth}%"></span>
                    <span class="summary-chart-segment summary-chart-running" style="width:${runningWidth}%"></span>
                </div>
                <strong class="summary-chart-value">${escapeHTML(formatMinutes(total))}</strong>
            </div>`;
        }).join("");
    }

    function renderComparisons(taskDetails, summary) {
        const list = document.getElementById("comparisonList");
        if (!taskDetails.length) {
            list.innerHTML = '<p class="summary-placeholder">No tasks were tracked during this period.</p>';
            return;
        }

        list.innerHTML = taskDetails.map(task => {
            const title = task.task_title || "Deleted task";
            const actual = Math.max(0, Number(task.actual_minutes) || 0);
            const estimate = task.estimated_minutes;
            const hasEstimate = estimate !== null && estimate !== undefined && Number.isFinite(Number(estimate));
            const estimateValue = hasEstimate ? Math.max(0, Number(estimate)) : null;
            const percent = estimateValue > 0 ? actual / estimateValue * 100 : null;
            const width = percent === null ? 0 : Math.min(100, percent);
            const isOver = percent !== null && percent > 100;
            const progressText = !hasEstimate
                ? "No estimate set"
                : estimateValue === 0
                    ? "0m estimate · progress unavailable"
                    : `${Math.round(percent)}% of estimate`;
            const periodMinutes = Number(task.actual_minutes_in_period) || 0;
            const actualDescription = task.is_deleted_task
                ? "period actual / no estimate"
                : `actual / ${hasEstimate ? formatMinutes(estimateValue) : "no estimate"}`;

            return `<article class="summary-comparison-row">
                <div class="summary-comparison-heading">
                    <div class="summary-comparison-copy">
                        <h3>${escapeHTML(title)}</h3>
                        <p>${escapeHTML(formatMinutes(periodMinutes))} tracked in this period</p>
                    </div>
                    <div class="summary-comparison-total ${isOver ? "is-over" : ""}">
                        <strong>${escapeHTML(formatMinutes(actual))}</strong>
                        <span>${escapeHTML(actualDescription)}</span>
                    </div>
                </div>
                ${estimateValue > 0
                    ? `<div class="summary-progress-track" role="progressbar"
                        aria-label="${escapeHTML(title)} lifetime estimate progress"
                        aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100, Math.round(percent))}">
                        <span class="${isOver ? "is-over" : ""}" style="width:${width}%"></span>
                    </div>`
                    : ""}
                <p class="summary-progress-note">${escapeHTML(progressText)}</p>
            </article>`;
        }).join("");

        document.getElementById("activityCaption").textContent =
            `${formatMinutes(summary.total_minutes)} total · ${summary.timezone || "UTC"} local time`;
    }

    function renderEntries(entries) {
        const list = document.getElementById("entriesList");
        if (!entries.length) {
            list.innerHTML = '<p class="summary-placeholder">No time entries started during this period.</p>';
            return;
        }

        list.innerHTML = entries.map(session => {
            const title = session.task_deleted ? "Deleted task" : (session.task_title || "Untitled task");
            const isRunning = session.status === "running";
            const minutes = isRunning
                ? session.live_elapsed_minutes
                : session.duration_minutes;
            const status = String(session.status || "unknown");
            const deleteAction = session.can_delete === true
                ? `<button class="btn btn-ghost btn-sm summary-delete-button" type="button"
                    data-delete-session="${escapeHTML(session._id)}" aria-label="Delete time entry for ${escapeHTML(title)}">
                    Delete
                </button>`
                : "";

            return `<article class="summary-entry">
                <div class="summary-entry-main">
                    <h3>${escapeHTML(title)}</h3>
                    <p>${escapeHTML(formatDateTime(session.start_time))}</p>
                    <span class="summary-entry-status status-${escapeHTML(status)}">${escapeHTML(status)}</span>
                    ${session.task_deleted ? '<span class="summary-entry-deleted">Task deleted</span>' : ""}
                </div>
                <div class="summary-entry-actions">
                    <strong>${escapeHTML(formatMinutes(minutes))}</strong>
                    ${deleteAction}
                </div>
            </article>`;
        }).join("");
    }

    async function fetchTaskDetails(tasks) {
        return Promise.all(tasks.map(async task => {
            if (task.task_deleted || !task.task_id) {
                return {
                    ...task,
                    actual_minutes: task.actual_minutes_in_period,
                    estimated_minutes: null,
                    is_deleted_task: true
                };
            }

            const detail = await apiGet(`/timer/summary/${encodeURIComponent(task.task_id)}`);
            return { ...task, ...detail };
        }));
    }

    async function loadSummary() {
        const requestId = ++state.requestId;
        const date = dateInput.value || state.date;
        state.date = date;
        state.range = document.querySelector("[data-range].is-active")?.dataset.range || state.range;
        updateRangeControls();
        summaryError.hidden = true;
        document.getElementById("entriesError").hidden = true;
        summaryStatus.textContent = "";
        setBusy(true);

        const query = new URLSearchParams({
            range: state.range,
            date: state.date,
            timezone: getTimezone()
        });

        try {
            const summary = await apiGet(`/timer/summary?${query.toString()}`);
            if (!summary || !Array.isArray(summary.by_task) || !Array.isArray(summary.daily_breakdown)) {
                throw new Error("The time summary response was incomplete.");
            }

            const sessionQuery = new URLSearchParams({
                from: summary.period_start,
                to: summary.period_end,
                page: "1",
                limit: "100"
            });
            const [sessionsResult, taskDetails] = await Promise.all([
                apiGet(`/timer/sessions?${sessionQuery.toString()}`),
                fetchTaskDetails(summary.by_task)
            ]);
            if (requestId !== state.requestId) return;
            if (!sessionsResult || !Array.isArray(sessionsResult.sessions)) {
                throw new Error("The time entries response was incomplete.");
            }

            state.summary = summary;
            state.entries = sessionsResult.sessions;
            state.pagination = sessionsResult.pagination || null;
            renderPeriod(summary);
            renderStats(summary, taskDetails);
            renderActivity(summary);
            renderComparisons(taskDetails, summary);
            renderEntries(state.entries);
            loadMoreButton.hidden = !state.pagination?.has_next_page;
            setError("");
        } catch (error) {
            if (requestId !== state.requestId) return;
            setError(error.message || "Unable to load your time summary. Please try again.");
            summaryStatus.textContent = "";
        } finally {
            if (requestId === state.requestId) setBusy(false);
        }
    }

    function openDeleteModal(sessionId, opener) {
        const session = state.entries.find(item => String(item._id) === String(sessionId));
        if (!session || session.can_delete !== true) return;

        state.pendingDelete = session;
        state.deleteOpener = opener;
        deleteError.hidden = true;
        deleteError.textContent = "";
        document.getElementById("deleteDescription").textContent =
            `Delete the completed time entry for "${session.task_title || "Deleted task"}"? This cannot be undone.`;
        deleteModal.classList.remove("hidden");
        deleteModal.setAttribute("aria-hidden", "false");
        deleteDialog.focus();
    }

    function closeDeleteModal() {
        if (state.deleting) return;
        deleteModal.classList.add("hidden");
        deleteModal.setAttribute("aria-hidden", "true");
        state.pendingDelete = null;
        if (state.deleteOpener?.isConnected) state.deleteOpener.focus();
    }

    async function confirmDelete() {
        if (!state.pendingDelete || state.deleting) return;

        state.deleting = true;
        deleteButton.disabled = true;
        deleteButton.textContent = "Deleting…";
        deleteError.hidden = true;

        try {
            const sessionId = state.pendingDelete._id;
            await apiDelete(`/timer/delete?session_id=${encodeURIComponent(sessionId)}`);
            deleteModal.classList.add("hidden");
            deleteModal.setAttribute("aria-hidden", "true");
            state.pendingDelete = null;
            await loadSummary();
            summaryStatus.textContent = "Time entry deleted.";
        } catch (error) {
            deleteError.textContent = error.message || "Could not delete this time entry.";
            deleteError.hidden = false;
        } finally {
            state.deleting = false;
            deleteButton.disabled = false;
            deleteButton.textContent = "Delete entry";
            if (deleteModal.classList.contains("hidden") && state.deleteOpener?.isConnected) {
                state.deleteOpener.focus();
            }
        }
    }

    async function loadMoreEntries() {
        if (!state.summary || !state.pagination?.has_next_page || state.loadingMore) return;

        const requestId = state.requestId;
        state.loadingMore = true;
        loadMoreButton.disabled = true;
        loadMoreButton.textContent = "Loading…";
        document.getElementById("entriesError").hidden = true;

        const query = new URLSearchParams({
            from: state.summary.period_start,
            to: state.summary.period_end,
            page: String(state.pagination.page + 1),
            limit: "100"
        });

        try {
            const result = await apiGet(`/timer/sessions?${query.toString()}`);
            if (requestId !== state.requestId) return;
            if (!result || !Array.isArray(result.sessions)) {
                throw new Error("The time entries response was incomplete.");
            }
            state.entries = state.entries.concat(result.sessions);
            state.pagination = result.pagination || null;
            renderEntries(state.entries);
            loadMoreButton.hidden = !state.pagination?.has_next_page;
        } catch (error) {
            if (requestId === state.requestId) {
                const entriesError = document.getElementById("entriesError");
                entriesError.textContent = error.message || "Could not load older entries.";
                entriesError.hidden = false;
            }
        } finally {
            state.loadingMore = false;
            loadMoreButton.disabled = false;
            loadMoreButton.textContent = "Load older entries";
        }
    }

    document.querySelectorAll("[data-range]").forEach(button => {
        button.addEventListener("click", () => {
            if (state.range === button.dataset.range) return;
            state.range = button.dataset.range;
            updateRangeControls();
            loadSummary();
        });
    });

    dateInput.value = state.date;
    dateInput.addEventListener("change", () => {
        if (!dateInput.value) return;
        state.date = dateInput.value;
        loadSummary();
    });

    document.getElementById("refreshSummary").addEventListener("click", loadSummary);
    document.getElementById("retrySummary").addEventListener("click", loadSummary);
    loadMoreButton.addEventListener("click", loadMoreEntries);
    document.getElementById("cancelDelete").addEventListener("click", closeDeleteModal);
    deleteButton.addEventListener("click", confirmDelete);

    document.getElementById("entriesList").addEventListener("click", event => {
        const button = event.target.closest("[data-delete-session]");
        if (button) openDeleteModal(button.dataset.deleteSession, button);
    });

    deleteModal.addEventListener("click", event => {
        if (event.target === deleteModal) closeDeleteModal();
    });

    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !deleteModal.classList.contains("hidden")) {
            closeDeleteModal();
        }
    });

    updateRangeControls();
    loadSummary();
})();
