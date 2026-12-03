const mongoose = require('mongoose');
const Task = require('../models/Task');
const TimeSession = require('../models/TimeSession');

const TWO_HOURS_MINUTES = 120;
const ALLOWED_SESSION_STATUSES = ['running', 'paused', 'completed'];
const ALLOWED_SUMMARY_RANGES = ['daily', 'weekly'];
const MAX_HISTORY_LIMIT = 100;
const DEFAULT_HISTORY_LIMIT = 20;

/**
 * Create timer controller handlers with injectable dependencies for isolated testing.
 * Defaults to the backend Mongoose singleton, Task model, and TimeSession model.
 */
const createTimerController = (deps = {}) => {
  const dbMongoose = deps.mongoose || mongoose;
  const TaskModel = deps.Task || Task;
  const TimeSessionModel = deps.TimeSession || TimeSession;

  // Per-user in-process lock map to serialize timer mutations within a single Node process.
  // NOTE: Does not synchronize across multiple server instances; DB partial unique index is still needed.
  const userLocks = new Map();

  const withUserLock = async (userId, fn) => {
    const key = String(userId);
    const previous = userLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current, () => current);
    userLocks.set(key, tail);

    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (userLocks.get(key) === tail) {
        userLocks.delete(key);
      }
    }
  };

  const isDbConnected = () => dbMongoose.connection && dbMongoose.connection.readyState === 1;

  const isValidObjectId = (id) => {
    return typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id) && dbMongoose.Types.ObjectId.isValid(id);
  };

  const calculateDurationMinutes = (startTime, endTime, { allowZero = false } = {}) => {
    const startMs = new Date(startTime).getTime();
    const endMs = new Date(endTime).getTime();

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      return null;
    }

    if (allowZero ? endMs < startMs : endMs <= startMs) {
      return null;
    }

    const duration = (endMs - startMs) / 60000;
    if (!Number.isFinite(duration) || (allowZero ? duration < 0 : duration <= 0)) {
      return null;
    }

    return duration;
  };

  const getTaskLoggedMinutes = async (taskId, userId) => {
    const sessions = await TimeSessionModel.find({
      task_id: taskId,
      user_id: userId,
      status: { $in: ['paused', 'completed'] }
    });

    if (!Array.isArray(sessions) || sessions.length === 0) {
      return 0;
    }

    return sessions.reduce((total, item) => {
      const value = Number(item.duration_minutes);
      return Number.isFinite(value) && value >= 0 ? total + value : total;
    }, 0);
  };

  /**
   * Read persisted estimated_time safely from a raw/lean task document or hydrated Mongoose doc
   * without modifying backend/models/Task.js. Returns null when missing.
   */
  const extractEstimatedMinutes = (taskDoc) => {
    if (!taskDoc) return null;
    const raw = taskDoc.estimated_time !== undefined
      ? taskDoc.estimated_time
      : (taskDoc._doc ? taskDoc._doc.estimated_time : undefined);
    if (raw === undefined || raw === null) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : null;
  };

  const findTaskWithEstimate = async (taskId, userId) => {
    const query = TaskModel.findOne({ _id: taskId, user_id: userId });
    if (query && typeof query.lean === 'function') {
      return query.lean();
    }
    return query;
  };

  const findTasksByIdsWithEstimate = async (taskIds, userId) => {
    if (!Array.isArray(taskIds) || taskIds.length === 0) return [];
    const query = TaskModel.find({ _id: { $in: taskIds }, user_id: userId });
    if (query && typeof query.lean === 'function') {
      return query.lean();
    }
    return query;
  };

  const parsePositiveInt = (value, defaultValue) => {
    if (value === undefined) return defaultValue;
    if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
    return parsed;
  };

  const findDisallowedQueryKey = (queryObj, allowedKeys) => {
    if (!queryObj || typeof queryObj !== 'object') return null;
    for (const key of Object.keys(queryObj)) {
      if (!allowedKeys.includes(key)) {
        return key;
      }
    }
    return null;
  };

  const pad2 = (n) => String(n).padStart(2, '0');

  const parseCalendarDate = (dateStr) => {
    if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return null;
    }
    const [yStr, mStr, dStr] = dateStr.split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const day = Number(dStr);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() + 1 !== month ||
      probe.getUTCDate() !== day
    ) {
      return null;
    }
    return { year, month, day };
  };

  const formatCalendarDate = ({ year, month, day }) => `${year}-${pad2(month)}-${pad2(day)}`;

  const addCalendarDays = ({ year, month, day }, deltaDays) => {
    const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate()
    };
  };

  const validateTimezone = (tz) => {
    if (typeof tz !== 'string') return null;
    const trimmed = tz.trim();
    if (!trimmed || /\s/.test(trimmed)) return null;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
      return trimmed;
    } catch (error) {
      return null;
    }
  };

  const getZonedParts = (date, timeZone) => {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
    const parts = formatter.formatToParts(date);
    const map = {};
    for (const part of parts) {
      if (part.type !== 'literal') {
        map[part.type] = Number(part.value);
      }
    }
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour === 24 ? 0 : map.hour,
      minute: map.minute,
      second: map.second
    };
  };

  const getTimezoneOffsetMs = (utcMs, timeZone) => {
    const p = getZonedParts(new Date(utcMs), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    // Align sub-second part with utcMs
    return asUtc - (utcMs - (utcMs % 1000));
  };

  /**
   * Convert local calendar midnight (YYYY-MM-DD 00:00:00.000) in `timeZone`
   * to an exact UTC epoch timestamp in milliseconds, accounting for DST transitions.
   */
  const localMidnightToUtcMs = ({ year, month, day }, timeZone) => {
    const targetAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const guess1 = targetAsUtc - getTimezoneOffsetMs(targetAsUtc, timeZone);
    const guess2 = targetAsUtc - getTimezoneOffsetMs(guess1, timeZone);
    return targetAsUtc - getTimezoneOffsetMs(guess2, timeZone);
  };

  /**
   * @desc    Start a new timer or resume a paused task timer
   * @route   POST /api/timer/start
   * @access  Private
   */
  const startTimer = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const taskId = req.body && req.body.task_id;
      if (!isValidObjectId(taskId)) {
        return res.status(400).json({
          message: 'Valid task_id is required'
        });
      }

      const task = await TaskModel.findOne({ _id: taskId, user_id: req.user._id });
      if (!task) {
        return res.status(404).json({
          message: 'Task not found'
        });
      }

      const result = await withUserLock(req.user._id, async () => {
        const existingRunning = await TimeSessionModel.findOne({
          user_id: req.user._id,
          status: 'running'
        });

        if (existingRunning) {
          return {
            status: 409,
            body: {
              message: 'A timer is already running. Pause or stop it before starting another.',
              active_session: existingRunning
            }
          };
        }

        const pausedSessions = await TimeSessionModel.find({
          user_id: req.user._id,
          task_id: taskId,
          status: 'paused'
        });

        const serverNow = new Date();
        let newSession;

        try {
          newSession = await TimeSessionModel.create({
            task_id: taskId,
            user_id: req.user._id,
            start_time: serverNow,
            end_time: null,
            duration_minutes: 0,
            status: 'running'
          });
        } catch (createError) {
          if (createError && createError.code === 11000) {
            const conflicting = await TimeSessionModel.findOne({
              user_id: req.user._id,
              status: 'running'
            }).catch(() => null);
            return {
              status: 409,
              body: {
                message: 'A timer is already running. Pause or stop it before starting another.',
                ...(conflicting && { active_session: conflicting })
              }
            };
          }
          throw createError;
        }

        // Finalize any prior paused interval(s) AFTER creating the new running session.
        // If finalization fails, roll back the new running session and any partially finalized
        // paused sessions; never swallow rollback failures silently.
        const hasPausedSessions = Array.isArray(pausedSessions) && pausedSessions.length > 0;
        const finalizedPausedIds = [];

        if (hasPausedSessions) {
          try {
            for (const paused of pausedSessions) {
              const finalized = await TimeSessionModel.findOneAndUpdate(
                { _id: paused._id, user_id: req.user._id, status: 'paused' },
                { $set: { status: 'completed' } },
                { new: true }
              );
              if (!finalized) {
                throw new Error('Failed to finalize previous paused interval');
              }
              finalizedPausedIds.push(paused._id);
            }
          } catch (finalizeError) {
            let rollbackError = null;

            try {
              const delResult = await TimeSessionModel.deleteOne({
                _id: newSession._id,
                user_id: req.user._id
              });
              if (delResult && delResult.deletedCount === 0) {
                rollbackError = new Error('Rollback removed 0 documents for new running session');
              }
            } catch (err) {
              rollbackError = err;
            }

            for (const finalizedId of finalizedPausedIds) {
              try {
                await TimeSessionModel.findOneAndUpdate(
                  { _id: finalizedId, user_id: req.user._id, status: 'completed' },
                  { $set: { status: 'paused' } },
                  { new: true }
                );
              } catch (restoreErr) {
                rollbackError = rollbackError || restoreErr;
              }
            }

            if (rollbackError) {
              console.error('Timer resume rollback failed:', rollbackError.message);
              const combinedError = new Error(
                'Failed to finalize paused timer and rollback failed; active timer state may require recovery'
              );
              combinedError.cause = finalizeError;
              combinedError.rollbackError = rollbackError;
              throw combinedError;
            }

            throw finalizeError;
          }
        }

        const previouslyLoggedMinutes = await getTaskLoggedMinutes(taskId, req.user._id);

        return {
          status: 201,
          body: {
            message: hasPausedSessions ? 'Timer resumed' : 'Timer started',
            resumed: hasPausedSessions,
            server_time: serverNow.toISOString(),
            session: newSession,
            previously_logged_minutes: previouslyLoggedMinutes
          }
        };
      });

      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Pause the user's running timer
   * @route   POST /api/timer/pause
   * @access  Private
   */
  const pauseTimer = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const sessionId = req.body && req.body.session_id;
      if (!isValidObjectId(sessionId)) {
        return res.status(400).json({
          message: 'Valid session_id is required'
        });
      }

      const result = await withUserLock(req.user._id, async () => {
        const session = await TimeSessionModel.findOne({
          _id: sessionId,
          user_id: req.user._id
        });

        if (!session) {
          return {
            status: 404,
            body: { message: 'Time session not found' }
          };
        }

        if (session.status !== 'running') {
          return {
            status: 409,
            body: { message: 'Only a running timer can be paused' }
          };
        }

        const serverNow = new Date();
        const durationMinutes = calculateDurationMinutes(session.start_time, serverNow, { allowZero: true });
        if (durationMinutes === null) {
          return {
            status: 400,
            body: { message: 'Calculated duration is invalid' }
          };
        }

        const updatedSession = await TimeSessionModel.findOneAndUpdate(
          { _id: sessionId, user_id: req.user._id, status: 'running' },
          {
            $set: {
              end_time: serverNow,
              duration_minutes: durationMinutes,
              status: 'paused'
            }
          },
          { new: true }
        );

        if (!updatedSession) {
          return {
            status: 409,
            body: { message: 'Timer state changed concurrently; cannot pause' }
          };
        }

        const taskTotalMinutes = await getTaskLoggedMinutes(updatedSession.task_id, req.user._id);

        return {
          status: 200,
          body: {
            message: 'Timer paused',
            session: updatedSession,
            task_total_minutes: taskTotalMinutes
          }
        };
      });

      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Stop a running or paused timer
   * @route   POST /api/timer/stop
   * @access  Private
   */
  const stopTimer = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const sessionId = req.body && req.body.session_id;
      if (!isValidObjectId(sessionId)) {
        return res.status(400).json({
          message: 'Valid session_id is required'
        });
      }

      const result = await withUserLock(req.user._id, async () => {
        const session = await TimeSessionModel.findOne({
          _id: sessionId,
          user_id: req.user._id
        });

        if (!session) {
          return {
            status: 404,
            body: { message: 'Time session not found' }
          };
        }

        if (session.status === 'completed') {
          return {
            status: 409,
            body: { message: 'Timer is already stopped' }
          };
        }

        let updatedSession;

        if (session.status === 'running') {
          const serverNow = new Date();
          const durationMinutes = calculateDurationMinutes(session.start_time, serverNow, { allowZero: true });
          if (durationMinutes === null) {
            return {
              status: 400,
              body: { message: 'Calculated duration is invalid' }
            };
          }

          updatedSession = await TimeSessionModel.findOneAndUpdate(
            { _id: sessionId, user_id: req.user._id, status: 'running' },
            {
              $set: {
                end_time: serverNow,
                duration_minutes: durationMinutes,
                status: 'completed'
              }
            },
            { new: true }
          );
        } else if (session.status === 'paused') {
          updatedSession = await TimeSessionModel.findOneAndUpdate(
            { _id: sessionId, user_id: req.user._id, status: 'paused' },
            {
              $set: {
                status: 'completed'
              }
            },
            { new: true }
          );
        }

        if (!updatedSession) {
          return {
            status: 409,
            body: { message: 'Timer state changed concurrently; cannot stop' }
          };
        }

        const taskTotalMinutes = await getTaskLoggedMinutes(updatedSession.task_id, req.user._id);
        const exceededTwoHours = Number(updatedSession.duration_minutes) > TWO_HOURS_MINUTES;

        return {
          status: 200,
          body: {
            message: 'Timer stopped',
            session: updatedSession,
            task_total_minutes: taskTotalMinutes,
            exceeded_two_hours: exceededTwoHours
          }
        };
      });

      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Edit a completed time entry
   * @route   PATCH /api/timer/edit
   * @access  Private
   */
  const editTimeEntry = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const { session_id: sessionId, start_time: rawStart, end_time: rawEnd } = req.body || {};

      if (!isValidObjectId(sessionId)) {
        return res.status(400).json({
          message: 'Valid session_id is required'
        });
      }

      if (!rawStart || !rawEnd || typeof rawStart !== 'string' || typeof rawEnd !== 'string') {
        return res.status(400).json({
          message: 'start_time and end_time must be valid ISO date strings'
        });
      }

      const newStart = new Date(rawStart);
      const newEnd = new Date(rawEnd);

      if (Number.isNaN(newStart.getTime()) || Number.isNaN(newEnd.getTime())) {
        return res.status(400).json({
          message: 'Invalid start_time or end_time format'
        });
      }

      const serverNow = new Date();
      if (newStart.getTime() > serverNow.getTime() || newEnd.getTime() > serverNow.getTime()) {
        return res.status(400).json({
          message: 'Timestamps cannot be in the future'
        });
      }

      const durationMinutes = calculateDurationMinutes(newStart, newEnd, { allowZero: false });
      if (durationMinutes === null) {
        return res.status(400).json({
          message: 'end_time must be strictly after start_time'
        });
      }

      const result = await withUserLock(req.user._id, async () => {
        const session = await TimeSessionModel.findOne({
          _id: sessionId,
          user_id: req.user._id
        });

        if (!session) {
          return {
            status: 404,
            body: { message: 'Time session not found' }
          };
        }

        if (session.status !== 'completed') {
          return {
            status: 409,
            body: { message: 'Only completed time entries can be edited' }
          };
        }

        const overlapping = await TimeSessionModel.findOne({
          _id: { $ne: session._id },
          user_id: req.user._id,
          start_time: { $lt: newEnd },
          $or: [
            { end_time: null },
            { end_time: { $gt: newStart } }
          ]
        });

        if (overlapping) {
          return {
            status: 409,
            body: { message: 'Edited time interval overlaps with an existing time entry' }
          };
        }

        const updatedSession = await TimeSessionModel.findOneAndUpdate(
          { _id: sessionId, user_id: req.user._id, status: 'completed' },
          {
            $set: {
              start_time: newStart,
              end_time: newEnd,
              duration_minutes: durationMinutes
            }
          },
          { new: true }
        );

        if (!updatedSession) {
          return {
            status: 409,
            body: { message: 'Time entry state changed concurrently; cannot edit' }
          };
        }

        const taskTotalMinutes = await getTaskLoggedMinutes(updatedSession.task_id, req.user._id);

        return {
          status: 200,
          body: {
            message: 'Time entry updated',
            session: updatedSession,
            task_total_minutes: taskTotalMinutes
          }
        };
      });

      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Delete a completed time entry
   * @route   DELETE /api/timer/delete
   * @access  Private
   */
  const deleteTimeEntry = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const bodySessionId = req.body && req.body.session_id;
      const querySessionId = req.query && req.query.session_id;

      if (
        bodySessionId !== undefined &&
        querySessionId !== undefined &&
        String(bodySessionId) !== String(querySessionId)
      ) {
        return res.status(400).json({
          message: 'Conflicting session_id provided in body and query'
        });
      }

      const sessionId = bodySessionId !== undefined ? bodySessionId : querySessionId;
      if (!isValidObjectId(sessionId)) {
        return res.status(400).json({
          message: 'Valid session_id is required'
        });
      }

      const result = await withUserLock(req.user._id, async () => {
        const session = await TimeSessionModel.findOne({
          _id: sessionId,
          user_id: req.user._id
        });

        if (!session) {
          return {
            status: 404,
            body: { message: 'Time session not found' }
          };
        }

        if (session.status !== 'completed') {
          return {
            status: 409,
            body: { message: 'Only completed time entries can be deleted' }
          };
        }

        const deletedSession = await TimeSessionModel.findOneAndDelete({
          _id: sessionId,
          user_id: req.user._id,
          status: 'completed'
        });

        if (!deletedSession) {
          return {
            status: 409,
            body: { message: 'Time entry state changed concurrently; cannot delete' }
          };
        }

        const taskTotalMinutes = await getTaskLoggedMinutes(deletedSession.task_id, req.user._id);

        return {
          status: 200,
          body: {
            message: 'Time entry deleted',
            deleted_session_id: deletedSession._id,
            task_id: deletedSession.task_id,
            task_total_minutes: taskTotalMinutes
          }
        };
      });

      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Recover active running timer and paused sessions for authenticated user
   * @route   GET /api/timer/active
   * @access  Private
   */
  const getActiveTimer = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const serverNow = new Date();

      const activeSession = await TimeSessionModel.findOne({
        user_id: req.user._id,
        status: 'running'
      });

      const pausedSessions = await TimeSessionModel.find({
        user_id: req.user._id,
        status: 'paused'
      });

      let previouslyLoggedMinutes = 0;
      let currentElapsedMinutes = 0;
      let exceededTwoHours = false;

      if (activeSession) {
        const elapsed = calculateDurationMinutes(activeSession.start_time, serverNow, { allowZero: true });
        currentElapsedMinutes = elapsed === null ? 0 : elapsed;
        previouslyLoggedMinutes = await getTaskLoggedMinutes(activeSession.task_id, req.user._id);
        exceededTwoHours = currentElapsedMinutes > TWO_HOURS_MINUTES;
      }

      const sortedPausedSessions = Array.isArray(pausedSessions)
        ? [...pausedSessions].sort((a, b) => new Date(b.start_time).getTime() - new Date(a.start_time).getTime())
        : [];

      return res.status(200).json({
        server_time: serverNow.toISOString(),
        active_session: activeSession || null,
        paused_sessions: sortedPausedSessions,
        previously_logged_minutes: previouslyLoggedMinutes,
        current_elapsed_minutes: currentElapsedMinutes,
        exceeded_two_hours: exceededTwoHours
      });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Get paginated time session history for the authenticated user
   * @route   GET /api/timer/sessions
   * @access  Private
   */
  const getSessionHistory = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const queryObj = req.query || {};
      const disallowedKey = findDisallowedQueryKey(queryObj, ['task_id', 'status', 'page', 'limit', 'from', 'to']);
      if (disallowedKey) {
        return res.status(400).json({
          message: `Unsupported query parameter: ${disallowedKey}`
        });
      }

      const {
        task_id: taskId,
        status,
        page: rawPage,
        limit: rawLimit,
        from: rawFrom,
        to: rawTo
      } = queryObj;

      if (taskId !== undefined) {
        if (!isValidObjectId(taskId)) {
          return res.status(400).json({
            message: 'Invalid task_id parameter'
          });
        }
        const ownedTask = await TaskModel.findOne({ _id: taskId, user_id: req.user._id });
        if (!ownedTask) {
          return res.status(404).json({
            message: 'Task not found'
          });
        }
      }

      if (status !== undefined) {
        if (typeof status !== 'string' || !ALLOWED_SESSION_STATUSES.includes(status)) {
          return res.status(400).json({
            message: `Invalid status parameter. Allowed values: ${ALLOWED_SESSION_STATUSES.join(', ')}`
          });
        }
      }

      const page = parsePositiveInt(rawPage, 1);
      if (page === null) {
        return res.status(400).json({
          message: 'page must be a positive integer'
        });
      }

      const limit = parsePositiveInt(rawLimit, DEFAULT_HISTORY_LIMIT);
      if (limit === null || limit > MAX_HISTORY_LIMIT) {
        return res.status(400).json({
          message: `limit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`
        });
      }

      let fromDate = null;
      let toDate = null;

      if (rawFrom !== undefined) {
        if (typeof rawFrom !== 'string' || rawFrom.trim() === '') {
          return res.status(400).json({ message: 'Invalid from timestamp' });
        }
        fromDate = new Date(rawFrom);
        if (Number.isNaN(fromDate.getTime())) {
          return res.status(400).json({ message: 'Invalid from timestamp' });
        }
      }

      if (rawTo !== undefined) {
        if (typeof rawTo !== 'string' || rawTo.trim() === '') {
          return res.status(400).json({ message: 'Invalid to timestamp' });
        }
        toDate = new Date(rawTo);
        if (Number.isNaN(toDate.getTime())) {
          return res.status(400).json({ message: 'Invalid to timestamp' });
        }
      }

      if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
        return res.status(400).json({
          message: 'from timestamp must be before or equal to to timestamp'
        });
      }

      const filter = { user_id: req.user._id };
      if (taskId !== undefined) filter.task_id = taskId;
      if (status !== undefined) filter.status = status;

      if (fromDate || toDate) {
        filter.start_time = {};
        if (fromDate) filter.start_time.$gte = fromDate;
        if (toDate) filter.start_time.$lte = toDate;
      }

      const serverNow = new Date();
      const matched = await TimeSessionModel.find(filter);
      const allSessions = Array.isArray(matched) ? matched : [];

      // Deterministic newest-first sort: start_time descending, then _id descending
      const sorted = [...allSessions].sort((a, b) => {
        const timeDiff = new Date(b.start_time).getTime() - new Date(a.start_time).getTime();
        if (timeDiff !== 0) return timeDiff;
        return String(b._id).localeCompare(String(a._id));
      });

      const totalItems = sorted.length;
      const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / limit);
      const offset = (page - 1) * limit;
      const pageItems = sorted.slice(offset, offset + limit);

      // Batch-fetch associated tasks for this page only (avoids N+1 queries)
      const uniqueTaskIds = [...new Set(pageItems.map((s) => String(s.task_id)))];
      const ownedTasks = await findTasksByIdsWithEstimate(uniqueTaskIds, req.user._id);
      const taskMap = new Map((Array.isArray(ownedTasks) ? ownedTasks : []).map((t) => [String(t._id), t]));

      const sessions = pageItems.map((session) => {
        const taskDoc = taskMap.get(String(session.task_id));
        const isRunning = session.status === 'running';
        const isCompleted = session.status === 'completed';
        const recordedDuration = isRunning ? 0 : (Number(session.duration_minutes) || 0);
        const liveElapsed = isRunning
          ? (calculateDurationMinutes(session.start_time, serverNow, { allowZero: true }) || 0)
          : 0;

        return {
          _id: session._id,
          task_id: session.task_id,
          task_title: taskDoc ? taskDoc.title : null,
          task_deleted: !taskDoc,
          status: session.status,
          start_time: session.start_time,
          end_time: session.end_time || null,
          duration_minutes: recordedDuration,
          recorded_duration_minutes: recordedDuration,
          live_elapsed_minutes: liveElapsed,
          can_edit: isCompleted,
          can_delete: isCompleted
        };
      });

      return res.status(200).json({
        sessions,
        pagination: {
          page,
          limit,
          total_items: totalItems,
          total_pages: totalPages,
          has_next_page: page * limit < totalItems,
          has_prev_page: page > 1 && totalItems > 0
        },
        server_time: serverNow.toISOString()
      });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Get estimated vs actual time summary for a single owned task
   * @route   GET /api/timer/summary/:taskId
   * @access  Private
   */
  const getTaskSummary = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const taskId = req.params && req.params.taskId;
      if (!isValidObjectId(taskId)) {
        return res.status(400).json({
          message: 'Valid taskId is required'
        });
      }

      const task = await findTaskWithEstimate(taskId, req.user._id);
      if (!task) {
        return res.status(404).json({
          message: 'Task not found'
        });
      }

      const serverNow = new Date();
      const sessions = await TimeSessionModel.find({
        task_id: taskId,
        user_id: req.user._id
      });
      const taskSessions = Array.isArray(sessions) ? sessions : [];

      let recordedMinutes = 0;
      let runningMinutes = 0;
      let completedSessionCount = 0;
      let isRunning = false;
      let isPaused = false;

      for (const session of taskSessions) {
        if (session.status === 'running') {
          isRunning = true;
          const live = calculateDurationMinutes(session.start_time, serverNow, { allowZero: true });
          runningMinutes += live === null ? 0 : live;
        } else {
          if (session.status === 'completed') completedSessionCount += 1;
          if (session.status === 'paused') isPaused = true;
          const recorded = Number(session.duration_minutes);
          if (Number.isFinite(recorded) && recorded >= 0) {
            recordedMinutes += recorded;
          }
        }
      }

      const actualMinutes = recordedMinutes + runningMinutes;
      const estimatedMinutes = extractEstimatedMinutes(task);

      let remainingMinutes = null;
      let varianceMinutes = null;
      let percentUsed = null;

      if (estimatedMinutes !== null) {
        remainingMinutes = Math.max(0, estimatedMinutes - actualMinutes);
        varianceMinutes = actualMinutes - estimatedMinutes;
        percentUsed = estimatedMinutes > 0
          ? (actualMinutes / estimatedMinutes) * 100
          : null;
      }

      return res.status(200).json({
        task_id: task._id,
        task_title: task.title,
        estimated_minutes: estimatedMinutes,
        recorded_minutes: recordedMinutes,
        running_minutes: runningMinutes,
        actual_minutes: actualMinutes,
        remaining_minutes: remainingMinutes,
        variance_minutes: varianceMinutes,
        percent_used: percentUsed,
        completed_session_count: completedSessionCount,
        is_running: isRunning,
        is_paused: isPaused,
        server_time: serverNow.toISOString()
      });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * @desc    Get daily or weekly time tracking summary for the authenticated user
   * @route   GET /api/timer/summary
   * @access  Private
   */
  const getTimeSummary = async (req, res, next) => {
    try {
      if (!isDbConnected()) {
        return res.status(503).json({
          message: 'Database connection is unavailable'
        });
      }

      const queryObj = req.query || {};
      const disallowedKey = findDisallowedQueryKey(queryObj, ['range', 'date', 'timezone']);
      if (disallowedKey) {
        return res.status(400).json({
          message: `Unsupported query parameter: ${disallowedKey}`
        });
      }

      const { range, date: rawDate, timezone: rawTimezone } = queryObj;

      if (typeof range !== 'string' || !ALLOWED_SUMMARY_RANGES.includes(range)) {
        return res.status(400).json({
          message: `Invalid range parameter. Allowed values: ${ALLOWED_SUMMARY_RANGES.join(', ')}`
        });
      }

      const timezone = rawTimezone === undefined ? 'UTC' : validateTimezone(rawTimezone);
      if (!timezone) {
        return res.status(400).json({
          message: 'Invalid IANA timezone'
        });
      }

      const serverNow = new Date();
      let refCalendarDate;

      if (rawDate === undefined) {
        const nowParts = getZonedParts(serverNow, timezone);
        refCalendarDate = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
      } else {
        refCalendarDate = parseCalendarDate(rawDate);
        if (!refCalendarDate) {
          return res.status(400).json({
            message: 'Invalid date parameter. Expected YYYY-MM-DD'
          });
        }
      }

      const dayDescriptors = [];
      if (range === 'daily') {
        const nextDay = addCalendarDays(refCalendarDate, 1);
        dayDescriptors.push({
          date: formatCalendarDate(refCalendarDate),
          startMs: localMidnightToUtcMs(refCalendarDate, timezone),
          endMs: localMidnightToUtcMs(nextDay, timezone),
          recorded_minutes: 0,
          running_minutes: 0,
          total_minutes: 0
        });
      } else {
        // Weekly: Monday (0) through Sunday (6) in the selected timezone
        const utcDayOfWeek = new Date(
          Date.UTC(refCalendarDate.year, refCalendarDate.month - 1, refCalendarDate.day)
        ).getUTCDay();
        const daysSinceMonday = (utcDayOfWeek + 6) % 7;
        const monday = addCalendarDays(refCalendarDate, -daysSinceMonday);

        for (let i = 0; i < 7; i += 1) {
          const dayCal = addCalendarDays(monday, i);
          const nextCal = addCalendarDays(monday, i + 1);
          dayDescriptors.push({
            date: formatCalendarDate(dayCal),
            startMs: localMidnightToUtcMs(dayCal, timezone),
            endMs: localMidnightToUtcMs(nextCal, timezone),
            recorded_minutes: 0,
            running_minutes: 0,
            total_minutes: 0
          });
        }
      }

      const periodStartMs = dayDescriptors[0].startMs;
      const periodEndMs = dayDescriptors[dayDescriptors.length - 1].endMs;
      const periodStartDate = new Date(periodStartMs);
      const periodEndDate = new Date(periodEndMs);

      const overlappingSessions = await TimeSessionModel.find({
        user_id: req.user._id,
        start_time: { $lt: periodEndDate },
        $or: [
          { end_time: null },
          { end_time: { $gt: periodStartDate } }
        ]
      });

      const candidates = Array.isArray(overlappingSessions) ? overlappingSessions : [];
      const taskTotalsMap = new Map();
      let totalMinutes = 0;
      let totalSessions = 0;

      for (const session of candidates) {
        const sessStartMs = new Date(session.start_time).getTime();
        const isRunning = session.status === 'running';
        const sessEndMs = isRunning
          ? serverNow.getTime()
          : (session.end_time ? new Date(session.end_time).getTime() : sessStartMs);

        if (!Number.isFinite(sessStartMs) || !Number.isFinite(sessEndMs) || sessEndMs <= sessStartMs) {
          continue;
        }

        const clippedStart = Math.max(sessStartMs, periodStartMs);
        const clippedEnd = Math.min(sessEndMs, periodEndMs);
        if (clippedEnd <= clippedStart) {
          continue;
        }

        const periodOverlapMinutes = (clippedEnd - clippedStart) / 60000;
        totalSessions += 1;
        totalMinutes += periodOverlapMinutes;

        for (const bucket of dayDescriptors) {
          const dayOverlapStart = Math.max(clippedStart, bucket.startMs);
          const dayOverlapEnd = Math.min(clippedEnd, bucket.endMs);
          if (dayOverlapEnd > dayOverlapStart) {
            const mins = (dayOverlapEnd - dayOverlapStart) / 60000;
            if (isRunning) {
              bucket.running_minutes += mins;
            } else {
              bucket.recorded_minutes += mins;
            }
            bucket.total_minutes += mins;
          }
        }

        const taskKey = String(session.task_id);
        const entry = taskTotalsMap.get(taskKey) || {
          task_id: session.task_id,
          actual_minutes_in_period: 0,
          session_count: 0
        };
        entry.actual_minutes_in_period += periodOverlapMinutes;
        entry.session_count += 1;
        taskTotalsMap.set(taskKey, entry);
      }

      const uniqueTaskIds = [...taskTotalsMap.keys()];
      const ownedTasks = await findTasksByIdsWithEstimate(uniqueTaskIds, req.user._id);
      const taskDocMap = new Map((Array.isArray(ownedTasks) ? ownedTasks : []).map((t) => [String(t._id), t]));

      const byTask = [...taskTotalsMap.entries()].map(([taskKey, agg]) => {
        const taskDoc = taskDocMap.get(taskKey);
        return {
          task_id: agg.task_id,
          task_title: taskDoc ? taskDoc.title : null,
          task_deleted: !taskDoc,
          estimated_minutes: taskDoc ? extractEstimatedMinutes(taskDoc) : null,
          estimate_scope: 'lifetime_task_estimate',
          actual_minutes_in_period: agg.actual_minutes_in_period,
          session_count: agg.session_count
        };
      });

      const dailyBreakdown = dayDescriptors.map(({ date, recorded_minutes, running_minutes, total_minutes }) => ({
        date,
        recorded_minutes,
        running_minutes,
        total_minutes
      }));

      return res.status(200).json({
        range,
        timezone,
        period_start: periodStartDate.toISOString(),
        period_end: periodEndDate.toISOString(),
        server_time: serverNow.toISOString(),
        total_minutes: totalMinutes,
        total_sessions: totalSessions,
        daily_breakdown: dailyBreakdown,
        by_task: byTask
      });
    } catch (error) {
      return next(error);
    }
  };

  return {
    startTimer,
    pauseTimer,
    stopTimer,
    editTimeEntry,
    deleteTimeEntry,
    getActiveTimer,
    getSessionHistory,
    getTaskSummary,
    getTimeSummary,
    _getActiveLockCount: () => userLocks.size
  };
};

const defaultController = createTimerController();

module.exports = {
  ...defaultController,
  createTimerController
};
