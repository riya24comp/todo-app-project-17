const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const crypto = require('node:crypto');
const path = require('node:path');

const makeId = () => crypto.randomBytes(12).toString('hex');

const matchesFilter = (doc, filter = {}) => {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      const anyMatch = condition.some((subFilter) => matchesFilter(doc, subFilter));
      if (!anyMatch) return false;
      continue;
    }

    const docVal = doc[key];

    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      if ('$in' in condition) {
        if (!condition.$in.map(String).includes(String(docVal))) return false;
      }
      if ('$ne' in condition) {
        if (String(docVal) === String(condition.$ne)) return false;
      }
      if ('$lt' in condition) {
        if (docVal === null || docVal === undefined) return false;
        if (!(new Date(docVal).getTime() < new Date(condition.$lt).getTime())) return false;
      }
      if ('$lte' in condition) {
        if (docVal === null || docVal === undefined) return false;
        if (!(new Date(docVal).getTime() <= new Date(condition.$lte).getTime())) return false;
      }
      if ('$gt' in condition) {
        if (docVal === null || docVal === undefined) return false;
        if (!(new Date(docVal).getTime() > new Date(condition.$gt).getTime())) return false;
      }
      if ('$gte' in condition) {
        if (docVal === null || docVal === undefined) return false;
        if (!(new Date(docVal).getTime() >= new Date(condition.$gte).getTime())) return false;
      }
      continue;
    }

    if (condition === null) {
      if (docVal !== null && docVal !== undefined) return false;
    } else if (String(docVal) !== String(condition)) {
      return false;
    }
  }
  return true;
};

const createInMemoryModel = (initialDocs = [], { beforeCreate } = {}) => {
  const docs = initialDocs.map((d) => ({ ...d }));
  const clone = (d) => (d ? { ...d } : null);

  const makeQueryResult = (result) => {
    const query = {
      sort() { return query; },
      select() { return query; },
      populate() { return query; },
      lean() { return query; },
      then(resolve, reject) {
        return Promise.resolve(result).then(resolve, reject);
      },
      catch(reject) {
        return Promise.resolve(result).catch(reject);
      }
    };
    return query;
  };

  return {
    _docs: () => docs,
    async create(payload) {
      if (beforeCreate) await beforeCreate(payload, docs);
      const doc = {
        _id: makeId(),
        end_time: null,
        duration_minutes: 0,
        status: 'running',
        ...payload
      };
      docs.push(doc);
      return clone(doc);
    },
    findOne(filter) {
      const found = docs.find((d) => matchesFilter(d, filter));
      return makeQueryResult(clone(found));
    },
    find(filter) {
      const found = docs.filter((d) => matchesFilter(d, filter)).map(clone);
      return makeQueryResult(found);
    },
    findById(id) {
      const found = docs.find((d) => String(d._id) === String(id));
      return makeQueryResult(clone(found));
    },
    async findOneAndUpdate(filter, update) {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return null;
      const patch = update && update.$set ? update.$set : update;
      docs[idx] = { ...docs[idx], ...patch };
      return clone(docs[idx]);
    },
    async findOneAndDelete(filter) {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return null;
      const [removed] = docs.splice(idx, 1);
      return clone(removed);
    },
    async deleteOne(filter) {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    }
  };
};

const createFakeMongoose = (readyState = 1) => {
  const models = {};
  class Schema {
    constructor(definition, options) {
      this.definition = definition;
      this.options = options;
    }
  }
  Schema.Types = { ObjectId: 'ObjectId' };

  return {
    connection: { readyState },
    Schema,
    models,
    Types: {
      ObjectId: {
        isValid: (val) => typeof val === 'string' && /^[a-fA-F0-9]{24}$/.test(val)
      }
    },
    model(name, schema) {
      if (models[name]) {
        const err = new Error(`Cannot overwrite \`${name}\` model once compiled.`);
        err.name = 'OverwriteModelError';
        throw err;
      }
      models[name] = { modelName: name, schema };
      return models[name];
    },
    connect: async () => ({ connection: { host: 'mock-host' } })
  };
};

const withMockedNpmPackages = async (fn) => {
  const originalLoad = Module._load;
  const originalResolve = Module._resolveFilename;
  const fakeMongoose = createFakeMongoose(1);
  const registeredRoutes = [];
  let capturedCorsOptions = null;

  const createRouterMock = () => {
    const stack = [];
    const router = {
      _stack: stack,
      use(...handlers) {
        stack.push({ method: 'USE', path: '*', handlers });
        return router;
      },
      get(p, ...handlers) {
        stack.push({ method: 'GET', path: p, handlers });
        return router;
      },
      post(p, ...handlers) {
        stack.push({ method: 'POST', path: p, handlers });
        return router;
      },
      put(p, ...handlers) {
        stack.push({ method: 'PUT', path: p, handlers });
        return router;
      },
      patch(p, ...handlers) {
        stack.push({ method: 'PATCH', path: p, handlers });
        return router;
      },
      delete(p, ...handlers) {
        stack.push({ method: 'DELETE', path: p, handlers });
        return router;
      },
      route(p) {
        const chain = {
          get(...h) { stack.push({ method: 'GET', path: p, handlers: h }); return chain; },
          post(...h) { stack.push({ method: 'POST', path: p, handlers: h }); return chain; },
          put(...h) { stack.push({ method: 'PUT', path: p, handlers: h }); return chain; },
          delete(...h) { stack.push({ method: 'DELETE', path: p, handlers: h }); return chain; }
        };
        return chain;
      }
    };
    return router;
  };

  const expressMock = () => ({
    use(arg1, arg2) {
      if (typeof arg1 === 'string' && arg2) {
        registeredRoutes.push({ prefix: arg1, router: arg2 });
      }
    },
    get(p, handler) {
      registeredRoutes.push({ method: 'GET', prefix: p, handler });
    },
    listen(port, cb) {
      if (cb) cb();
      return { close() {} };
    }
  });
  expressMock.json = () => (req, res, next) => next && next();
  expressMock.static = () => (req, res, next) => next && next();
  expressMock.Router = createRouterMock;

  const jwtMock = {
    sign: (payload) => `mock.${Buffer.from(JSON.stringify(payload)).toString('base64')}.sig`,
    verify: (token) => {
      if (!token || !token.startsWith('valid-user-')) {
        const err = new Error('invalid token');
        err.name = 'JsonWebTokenError';
        throw err;
      }
      return { id: token.replace('valid-user-', ''), role: 'user' };
    }
  };

  const mockPackages = {
    mongoose: fakeMongoose,
    express: expressMock,
    jsonwebtoken: jwtMock,
    cors: (opts) => {
      capturedCorsOptions = opts;
      return (req, res, next) => next && next();
    },
    dotenv: { config: () => ({ parsed: {} }) },
    bcryptjs: {
      genSalt: async () => 'salt',
      hash: async (pw) => `hash:${pw}`,
      compare: async (pw, h) => h === `hash:${pw}`
    }
  };

  Module._resolveFilename = function (request, parent, isMain, options) {
    if (Object.prototype.hasOwnProperty.call(mockPackages, request)) {
      return request;
    }
    return originalResolve.call(this, request, parent, isMain, options);
  };

  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mockPackages, request)) {
      return mockPackages[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return await fn({
      fakeMongoose,
      registeredRoutes,
      getCorsOptions: () => capturedCorsOptions
    });
  } finally {
    Module._load = originalLoad;
    Module._resolveFilename = originalResolve;
  }
};

const invokeHandler = async (handler, { user, body, query, params } = {}) => {
  const req = {
    user: user || { _id: makeId(), role: 'user' },
    body: body !== undefined ? body : {},
    query: query || {},
    params: params || {}
  };
  let statusCode = 200;
  let jsonBody = null;
  let nextErr = null;

  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(data) {
      jsonBody = data;
      return res;
    }
  };

  await handler(req, res, (err) => {
    nextErr = err;
  });

  if (nextErr) throw nextErr;
  return { status: statusCode, body: jsonBody };
};

const setupTimerHarness = async ({ readyState = 1, tasks = [], sessions = [], beforeCreate } = {}) => {
  let createTimerController;
  await withMockedNpmPackages(async () => {
    const ctrlPath = path.resolve(__dirname, '../controllers/timerController.js');
    delete require.cache[ctrlPath];
    ({ createTimerController } = require(ctrlPath));
  });

  const fakeMongoose = createFakeMongoose(readyState);
  const TaskModel = createInMemoryModel(tasks);
  const TimeSessionModel = createInMemoryModel(sessions, { beforeCreate });
  const controller = createTimerController({
    mongoose: fakeMongoose,
    Task: TaskModel,
    TimeSession: TimeSessionModel
  });

  return { controller, fakeMongoose, TaskModel, TimeSessionModel };
};

test('1-3. Start timer, reject duplicate start, and reject starting another task while running', async () => {
  const userId = makeId();
  const task1 = makeId();
  const task2 = makeId();
  const { controller } = await setupTimerHarness({
    tasks: [
      { _id: task1, user_id: userId, title: 'Task 1' },
      { _id: task2, user_id: userId, title: 'Task 2' }
    ]
  });

  const startRes = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: task1 }
  });
  assert.equal(startRes.status, 201);
  assert.equal(startRes.body.resumed, false);
  assert.equal(startRes.body.previously_logged_minutes, 0);
  assert.equal(startRes.body.session.status, 'running');
  assert.equal(startRes.body.session.end_time, null);
  assert.equal(startRes.body.session.duration_minutes, 0);

  const dupRes = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: task1 }
  });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.body.active_session._id, startRes.body.session._id);

  const otherTaskRes = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: task2 }
  });
  assert.equal(otherTaskRes.status, 409);
  assert.equal(controller._getActiveLockCount(), 0);
});

test('4-10. Pause, resume, rollback (including failed rollback), stop, stop while paused, exclude paused time, repeated pause/stop', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T10:00:00.000Z').getTime() });

  const userId = makeId();
  const taskId = makeId();
  const { controller, TimeSessionModel } = await setupTimerHarness({
    tasks: [{ _id: taskId, user_id: userId, title: 'Lifecycle Task' }]
  });

  const start1 = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: taskId }
  });
  assert.equal(start1.status, 201);

  t.mock.timers.tick(20 * 60 * 1000);
  const pause1 = await invokeHandler(controller.pauseTimer, {
    user: { _id: userId },
    body: { session_id: start1.body.session._id }
  });
  assert.equal(pause1.status, 200);
  assert.equal(pause1.body.session.status, 'paused');
  assert.equal(pause1.body.session.duration_minutes, 20);
  assert.equal(pause1.body.task_total_minutes, 20);

  const repeatPause = await invokeHandler(controller.pauseTimer, {
    user: { _id: userId },
    body: { session_id: start1.body.session._id }
  });
  assert.equal(repeatPause.status, 409);

  // Case A: Finalize fails, rollback deleteOne succeeds -> paused state preserved, no orphan running session
  const originalFindOneAndUpdate = TimeSessionModel.findOneAndUpdate;
  const originalDeleteOne = TimeSessionModel.deleteOne;
  TimeSessionModel.findOneAndUpdate = async () => {
    throw new Error('Simulated DB error during finalize');
  };
  await assert.rejects(
    () => invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: taskId } }),
    /Simulated DB error/
  );
  assert.equal(TimeSessionModel._docs().length, 1);
  assert.equal(TimeSessionModel._docs()[0].status, 'paused');
  assert.equal(controller._getActiveLockCount(), 0);

  // Case B: Finalize fails AND rollback itself fails -> explicit combined error thrown (never swallowed)
  TimeSessionModel.deleteOne = async () => {
    throw new Error('Simulated rollback failure');
  };
  await assert.rejects(
    () => invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: taskId } }),
    (err) => {
      assert.match(err.message, /rollback failed/i);
      assert.ok(err.rollbackError);
      assert.match(err.rollbackError.message, /Simulated rollback failure/);
      return true;
    }
  );
  assert.equal(controller._getActiveLockCount(), 0);
  // Remove simulated orphan doc from Case B before continuing lifecycle
  const orphan = TimeSessionModel._docs().find((d) => d.status === 'running');
  if (orphan) await originalDeleteOne({ _id: orphan._id });
  TimeSessionModel.findOneAndUpdate = originalFindOneAndUpdate;
  TimeSessionModel.deleteOne = originalDeleteOne;

  // Advance 15 minutes while paused -> Resume -> Advance 25 minutes -> Stop
  t.mock.timers.tick(15 * 60 * 1000);
  const resume1 = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: taskId }
  });
  assert.equal(resume1.status, 201);
  assert.equal(resume1.body.resumed, true);
  assert.equal(resume1.body.previously_logged_minutes, 20);

  // Stale session ID check after resume: old paused session ID is now completed and returns 409
  const stalePause = await invokeHandler(controller.pauseTimer, {
    user: { _id: userId },
    body: { session_id: start1.body.session._id }
  });
  assert.equal(stalePause.status, 409);

  const staleStop = await invokeHandler(controller.stopTimer, {
    user: { _id: userId },
    body: { session_id: start1.body.session._id }
  });
  assert.equal(staleStop.status, 409);

  t.mock.timers.tick(25 * 60 * 1000);
  const stop1 = await invokeHandler(controller.stopTimer, {
    user: { _id: userId },
    body: { session_id: resume1.body.session._id }
  });
  assert.equal(stop1.status, 200);
  assert.equal(stop1.body.session.status, 'completed');
  assert.equal(stop1.body.session.duration_minutes, 25);
  assert.equal(stop1.body.task_total_minutes, 45);

  const repeatStop = await invokeHandler(controller.stopTimer, {
    user: { _id: userId },
    body: { session_id: resume1.body.session._id }
  });
  assert.equal(repeatStop.status, 409);

  // Stop while paused without adding paused duration
  const start2 = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: taskId }
  });
  t.mock.timers.tick(10 * 60 * 1000);
  await invokeHandler(controller.pauseTimer, {
    user: { _id: userId },
    body: { session_id: start2.body.session._id }
  });
  t.mock.timers.tick(30 * 60 * 1000);
  const stopPaused = await invokeHandler(controller.stopTimer, {
    user: { _id: userId },
    body: { session_id: start2.body.session._id }
  });
  assert.equal(stopPaused.status, 200);
  assert.equal(stopPaused.body.session.duration_minutes, 10);
  assert.equal(stopPaused.body.task_total_minutes, 55);
});

test('Multiple paused sessions across tasks and partial rollback across multiple paused intervals on same task', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T10:00:00.000Z').getTime() });

  const userId = makeId();
  const taskA = makeId();
  const taskB = makeId();
  const pausedA1 = makeId();
  const pausedA2 = makeId();
  const pausedB1 = makeId();

  const { controller, TimeSessionModel } = await setupTimerHarness({
    tasks: [
      { _id: taskA, user_id: userId, title: 'Task A' },
      { _id: taskB, user_id: userId, title: 'Task B' }
    ],
    sessions: [
      {
        _id: pausedA1,
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-03T08:00:00.000Z'),
        end_time: new Date('2026-12-03T08:15:00.000Z'),
        duration_minutes: 15,
        status: 'paused'
      },
      {
        _id: pausedA2,
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-03T09:00:00.000Z'),
        end_time: new Date('2026-12-03T09:10:00.000Z'),
        duration_minutes: 10,
        status: 'paused'
      },
      {
        _id: pausedB1,
        task_id: taskB,
        user_id: userId,
        start_time: new Date('2026-12-03T09:30:00.000Z'),
        end_time: new Date('2026-12-03T09:40:00.000Z'),
        duration_minutes: 10,
        status: 'paused'
      }
    ]
  });

  // Simulate failure on the 2nd paused update; 1st must be restored back to 'paused'
  const realUpdate = TimeSessionModel.findOneAndUpdate;
  let updateCount = 0;
  TimeSessionModel.findOneAndUpdate = async (filter, update) => {
    if (filter.status === 'paused') {
      updateCount += 1;
      if (updateCount === 2) {
        throw new Error('Second paused update failed');
      }
    }
    return realUpdate(filter, update);
  };

  await assert.rejects(
    () => invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: taskA } }),
    /Second paused update failed/
  );
  assert.equal(TimeSessionModel._docs().find((d) => d._id === pausedA1).status, 'paused');
  assert.equal(TimeSessionModel._docs().find((d) => d._id === pausedA2).status, 'paused');
  assert.equal(TimeSessionModel._docs().filter((d) => d.status === 'running').length, 0);

  TimeSessionModel.findOneAndUpdate = realUpdate;

  // Now resume Task A cleanly -> Task A's paused intervals finalize, Task B's paused session remains paused
  const resumeA = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: taskA }
  });
  assert.equal(resumeA.status, 201);
  assert.equal(resumeA.body.resumed, true);
  assert.equal(resumeA.body.previously_logged_minutes, 25);
  assert.equal(TimeSessionModel._docs().find((d) => d._id === pausedA1).status, 'completed');
  assert.equal(TimeSessionModel._docs().find((d) => d._id === pausedA2).status, 'completed');
  assert.equal(TimeSessionModel._docs().find((d) => d._id === pausedB1).status, 'paused');
});

test('11 & 24. Active timer recovery separates previously logged vs current elapsed; >2h warning uses uninterrupted time only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00.000Z').getTime() });

  const userId = makeId();
  const taskId = makeId();
  const otherTaskId = makeId();
  const runningId = makeId();

  const { controller } = await setupTimerHarness({
    sessions: [
      {
        _id: makeId(),
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T05:00:00.000Z'),
        end_time: new Date('2026-12-03T07:10:00.000Z'),
        duration_minutes: 130,
        status: 'completed'
      },
      {
        _id: makeId(),
        task_id: otherTaskId,
        user_id: userId,
        start_time: new Date('2026-12-03T07:35:00.000Z'),
        end_time: new Date('2026-12-03T07:45:00.000Z'),
        duration_minutes: 10,
        status: 'paused'
      },
      {
        _id: runningId,
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T08:00:00.000Z'),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      }
    ]
  });

  // At +10 min: total task time is 140m (>2h), but uninterrupted running time is 10m -> exceeded_two_hours MUST be false
  t.mock.timers.tick(10 * 60 * 1000);
  const active10 = await invokeHandler(controller.getActiveTimer, { user: { _id: userId } });
  assert.equal(active10.status, 200);
  assert.equal(active10.body.previously_logged_minutes, 130);
  assert.equal(active10.body.current_elapsed_minutes, 10);
  assert.equal(active10.body.exceeded_two_hours, false);
  assert.equal(active10.body.paused_sessions.length, 1);

  // Advance another 125 min (total uninterrupted = 135m > 120m) -> exceeded_two_hours MUST be true, NOT auto-stopped
  t.mock.timers.tick(125 * 60 * 1000);
  const active135 = await invokeHandler(controller.getActiveTimer, { user: { _id: userId } });
  assert.equal(active135.body.active_session._id, runningId);
  assert.equal(active135.body.previously_logged_minutes, 130);
  assert.equal(active135.body.current_elapsed_minutes, 135);
  assert.equal(active135.body.exceeded_two_hours, true);

  const stopRes = await invokeHandler(controller.stopTimer, {
    user: { _id: userId },
    body: { session_id: runningId }
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.body.session.duration_minutes, 135);
  assert.equal(stopRes.body.exceeded_two_hours, true);
  assert.equal(stopRes.body.task_total_minutes, 265);
});

test('12-17. Edit & delete rules: valid edit, invalid/future/overlapping timestamps, delete body/query/conflict, block running/paused', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T12:00:00.000Z').getTime() });

  const userId = makeId();
  const taskId = makeId();
  const completedId = makeId();
  const completedId2 = makeId();
  const runningId = makeId();
  const pausedId = makeId();

  const { controller, TaskModel } = await setupTimerHarness({
    tasks: [{ _id: taskId, user_id: userId, title: 'Keep Me' }],
    sessions: [
      {
        _id: completedId,
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T09:00:00.000Z'),
        end_time: new Date('2026-12-03T09:30:00.000Z'),
        duration_minutes: 30,
        status: 'completed'
      },
      {
        _id: completedId2,
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T10:00:00.000Z'),
        end_time: new Date('2026-12-03T10:30:00.000Z'),
        duration_minutes: 30,
        status: 'completed'
      },
      {
        _id: pausedId,
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T11:00:00.000Z'),
        end_time: new Date('2026-12-03T11:10:00.000Z'),
        duration_minutes: 10,
        status: 'paused'
      },
      {
        _id: runningId,
        task_id: taskId,
        user_id: userId,
        start_time: new Date('2026-12-03T11:30:00.000Z'),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      }
    ]
  });

  const editOk = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: {
      session_id: completedId,
      start_time: '2026-12-03T09:00:00.000Z',
      end_time: '2026-12-03T09:45:00.000Z',
      duration_minutes: 9999
    }
  });
  assert.equal(editOk.status, 200);
  assert.equal(editOk.body.session.duration_minutes, 45);
  assert.equal(editOk.body.task_total_minutes, 85);

  const badFmt = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: { session_id: completedId, start_time: 'not-a-date', end_time: '2026-12-03T09:45:00.000Z' }
  });
  assert.equal(badFmt.status, 400);

  const inverted = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: { session_id: completedId, start_time: '2026-12-03T09:45:00.000Z', end_time: '2026-12-03T09:00:00.000Z' }
  });
  assert.equal(inverted.status, 400);

  const futureTs = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: { session_id: completedId, start_time: '2026-12-03T11:50:00.000Z', end_time: '2026-12-03T13:00:00.000Z' }
  });
  assert.equal(futureTs.status, 400);

  const overlapRes = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: {
      session_id: completedId,
      start_time: '2026-12-03T09:30:00.000Z',
      end_time: '2026-12-03T10:15:00.000Z'
    }
  });
  assert.equal(overlapRes.status, 409);

  const editRunning = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: { session_id: runningId, start_time: '2026-12-03T08:00:00.000Z', end_time: '2026-12-03T08:15:00.000Z' }
  });
  assert.equal(editRunning.status, 409);

  const editPaused = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userId },
    body: { session_id: pausedId, start_time: '2026-12-03T08:00:00.000Z', end_time: '2026-12-03T08:15:00.000Z' }
  });
  assert.equal(editPaused.status, 409);

  const delRunning = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userId },
    body: { session_id: runningId }
  });
  assert.equal(delRunning.status, 409);

  const delPaused = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userId },
    body: { session_id: pausedId }
  });
  assert.equal(delPaused.status, 409);

  const delConflict = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userId },
    body: { session_id: completedId },
    query: { session_id: completedId2 }
  });
  assert.equal(delConflict.status, 400);

  const delBodyOk = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userId },
    body: { session_id: completedId }
  });
  assert.equal(delBodyOk.status, 200);
  assert.equal(delBodyOk.body.task_total_minutes, 40);

  const delQueryOk = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userId },
    body: undefined,
    query: { session_id: completedId2 }
  });
  assert.equal(delQueryOk.status, 200);
  assert.equal(delQueryOk.body.task_total_minutes, 10);
  assert.equal(TaskModel._docs().length, 1);
});

test('18-22. Invalid ObjectId, missing/invalid JWT, cross-user access (404), DB unavailable (503) before protect', async () => {
  const userA = makeId();
  const userB = makeId();
  const taskA = makeId();
  const sessionA = makeId();

  const { controller } = await setupTimerHarness({
    tasks: [{ _id: taskA, user_id: userA, title: 'User A Task' }],
    sessions: [
      {
        _id: sessionA,
        task_id: taskA,
        user_id: userA,
        start_time: new Date('2026-12-03T09:00:00.000Z'),
        end_time: new Date('2026-12-03T09:10:00.000Z'),
        duration_minutes: 10,
        status: 'completed'
      }
    ]
  });

  for (const badId of ['invalid-id', '123456789012', '', null]) {
    const r = await invokeHandler(controller.startTimer, {
      user: { _id: userA },
      body: { task_id: badId }
    });
    assert.equal(r.status, 400);
  }

  const crossStart = await invokeHandler(controller.startTimer, {
    user: { _id: userB },
    body: { task_id: taskA }
  });
  assert.equal(crossStart.status, 404);

  const crossEdit = await invokeHandler(controller.editTimeEntry, {
    user: { _id: userB },
    body: {
      session_id: sessionA,
      start_time: '2026-12-03T09:00:00.000Z',
      end_time: '2026-12-03T09:05:00.000Z'
    }
  });
  assert.equal(crossEdit.status, 404);

  const crossDelete = await invokeHandler(controller.deleteTimeEntry, {
    user: { _id: userB },
    body: { session_id: sessionA }
  });
  assert.equal(crossDelete.status, 404);

  await withMockedNpmPackages(async ({ fakeMongoose }) => {
    const authMwPath = path.resolve(__dirname, '../middleware/authMiddleware.js');
    const userModelPath = path.resolve(__dirname, '../models/User.js');
    const timerRoutePath = path.resolve(__dirname, '../routes/timer.js');
    delete require.cache[authMwPath];
    delete require.cache[timerRoutePath];
    const UserModel = require(userModelPath);
    UserModel.findById = (id) => ({
      select: async () => (id === userA ? { _id: userA, role: 'user' } : null)
    });

    const { protect } = require(authMwPath);

    const runProtect = (headers) => new Promise((resolve) => {
      const req = { headers };
      let status = 200;
      const res = {
        status(c) { status = c; return res; },
        json(body) { resolve({ status, body, nextCalled: false }); }
      };
      protect(req, res, () => resolve({ status: 200, user: req.user, nextCalled: true }));
    });

    const missingJwt = await runProtect({});
    assert.equal(missingJwt.status, 401);

    const invalidJwt = await runProtect({ authorization: 'Bearer bogus-jwt' });
    assert.equal(invalidJwt.status, 401);

    const validJwt = await runProtect({ authorization: `Bearer valid-user-${userA}` });
    assert.equal(validJwt.nextCalled, true);

    // Verify timer router checks DB readiness BEFORE protect middleware runs
    const timerRouter = require(timerRoutePath);
    const useLayers = timerRouter._stack.filter((s) => s.method === 'USE');
    assert.ok(useLayers.length >= 2);
    const dbCheckMiddleware = useLayers[0].handlers[0];
    assert.equal(useLayers[1].handlers[0], protect);

    fakeMongoose.connection.readyState = 0;
    let dbStatus = 200;
    let dbJson = null;
    let nextCalled = false;
    dbCheckMiddleware(
      {},
      { status(c) { dbStatus = c; return this; }, json(b) { dbJson = b; return this; } },
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
    assert.equal(dbStatus, 503);
    assert.equal(dbJson.message, 'Database connection is unavailable');
  });

  const disconnectedHarness = await setupTimerHarness({ readyState: 0 });
  const dbDownStart = await invokeHandler(disconnectedHarness.controller.startTimer, {
    user: { _id: userA },
    body: { task_id: taskA }
  });
  assert.equal(dbDownStart.status, 503);
});

test('23. Concurrent start requests serialized safely and lock map cleans up completely', async () => {
  const userId = makeId();
  const task1 = makeId();
  const task2 = makeId();

  const { controller, TimeSessionModel } = await setupTimerHarness({
    tasks: [
      { _id: task1, user_id: userId, title: 'Concurrent 1' },
      { _id: task2, user_id: userId, title: 'Concurrent 2' }
    ],
    beforeCreate: async () => {
      await new Promise((r) => setTimeout(r, 15));
    }
  });

  const [res1, res2] = await Promise.all([
    invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: task1 } }),
    invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: task2 } })
  ]);

  assert.deepEqual([res1.status, res2.status].sort(), [201, 409]);
  assert.equal(TimeSessionModel._docs().filter((d) => d.status === 'running').length, 1);
  assert.equal(controller._getActiveLockCount(), 0);
});

test('25. Fractional-minute duration accuracy preserves sub-minute sessions (1s & 15s)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T10:00:00.000Z').getTime() });

  const userId = makeId();
  const taskId = makeId();
  const { controller } = await setupTimerHarness({
    tasks: [{ _id: taskId, user_id: userId, title: 'Short bursts' }]
  });

  const s1 = await invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: taskId } });
  t.mock.timers.tick(15 * 1000);
  const stop1 = await invokeHandler(controller.stopTimer, { user: { _id: userId }, body: { session_id: s1.body.session._id } });
  assert.equal(stop1.body.session.duration_minutes, 0.25);

  const s2 = await invokeHandler(controller.startTimer, { user: { _id: userId }, body: { task_id: taskId } });
  t.mock.timers.tick(1000);
  const stop2 = await invokeHandler(controller.stopTimer, { user: { _id: userId }, body: { session_id: s2.body.session._id } });
  assert.ok(stop2.body.session.duration_minutes > 0);
  assert.ok(Math.abs(stop2.body.session.duration_minutes - 1 / 60) < 1e-12);
});

test('26. Mocked wiring checks: timer router, server.js CORS & mounts, taskController', async () => {
  await withMockedNpmPackages(async ({ registeredRoutes, getCorsOptions }) => {
    const routerPath = path.resolve(__dirname, '../routes/timer.js');
    const serverPath = path.resolve(__dirname, '../server.js');
    const taskCtrlPath = path.resolve(__dirname, '../controllers/taskController.js');

    delete require.cache[routerPath];
    delete require.cache[serverPath];
    delete require.cache[taskCtrlPath];

    const timerRouter = require(routerPath);
    const routeSignatures = timerRouter._stack.map((r) => `${r.method} ${r.path}`);
    assert.ok(routeSignatures.includes('POST /start'));
    assert.ok(routeSignatures.includes('POST /pause'));
    assert.ok(routeSignatures.includes('POST /stop'));
    assert.ok(routeSignatures.includes('PATCH /edit'));
    assert.ok(routeSignatures.includes('DELETE /delete'));
    assert.ok(routeSignatures.includes('GET /active'));

    const { server } = require(serverPath);
    server.close();
    const prefixes = registeredRoutes.map((r) => r.prefix);
    assert.ok(prefixes.includes('/api/health'));
    assert.ok(prefixes.includes('/api/auth'));
    assert.ok(prefixes.includes('/api/tasks'));
    assert.ok(prefixes.includes('/api/admin'));
    assert.ok(prefixes.includes('/api/timer'));
    assert.ok(getCorsOptions().methods.includes('PATCH'));

    const taskCtrl = require(taskCtrlPath);
    for (const fnName of ['getTasks', 'getTaskById', 'createTask', 'updateTask', 'deleteTask']) {
      assert.equal(typeof taskCtrl[fnName], 'function');
    }
  });
});

test('Phase 4 (1-5, 19-20, 23): Session history pagination, deterministic sort, filtering, validation, deleted tasks, cross-user isolation, and 503', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T12:00:00.000Z').getTime() });

  const userA = makeId();
  const userB = makeId();
  const task1 = makeId();
  const task2 = makeId();
  const deletedTaskId = makeId();
  const taskB = makeId();

  const s1 = makeId();
  const s2 = makeId();
  const s3 = makeId();
  const s4 = makeId();
  const sOtherUser = makeId();

  const { controller } = await setupTimerHarness({
    tasks: [
      { _id: task1, user_id: userA, title: 'Backend API', estimated_time: 60 },
      { _id: task2, user_id: userA, title: 'Frontend UI' },
      { _id: taskB, user_id: userB, title: 'Secret Task' }
    ],
    sessions: [
      {
        _id: s1,
        task_id: task1,
        user_id: userA,
        start_time: new Date('2026-12-03T08:00:00.000Z'),
        end_time: new Date('2026-12-03T08:30:00.000Z'),
        duration_minutes: 30,
        status: 'completed'
      },
      {
        _id: s2,
        task_id: deletedTaskId,
        user_id: userA,
        start_time: new Date('2026-12-03T09:00:00.000Z'),
        end_time: new Date('2026-12-03T09:20:00.000Z'),
        duration_minutes: 20,
        status: 'completed'
      },
      {
        _id: s3,
        task_id: task2,
        user_id: userA,
        start_time: new Date('2026-12-03T10:00:00.000Z'),
        end_time: new Date('2026-12-03T10:15:00.000Z'),
        duration_minutes: 15,
        status: 'paused'
      },
      {
        _id: s4,
        task_id: task1,
        user_id: userA,
        start_time: new Date('2026-12-03T11:45:00.000Z'),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      },
      {
        _id: sOtherUser,
        task_id: taskB,
        user_id: userB,
        start_time: new Date('2026-12-03T11:00:00.000Z'),
        end_time: new Date('2026-12-03T11:50:00.000Z'),
        duration_minutes: 50,
        status: 'completed'
      }
    ]
  });

  // 1 & 2. Pagination and newest-first sorting
  const page1 = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userA },
    query: { page: '1', limit: '2' }
  });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.sessions.length, 2);
  assert.equal(page1.body.sessions[0]._id, s4);
  assert.equal(page1.body.sessions[0].recorded_duration_minutes, 0);
  assert.equal(page1.body.sessions[0].live_elapsed_minutes, 15);
  assert.equal(page1.body.sessions[0].can_edit, false);
  assert.equal(page1.body.sessions[0].can_delete, false);
  assert.equal(page1.body.sessions[1]._id, s3);
  assert.equal(page1.body.sessions[1].can_edit, false);
  assert.deepEqual(page1.body.pagination, {
    page: 1,
    limit: 2,
    total_items: 4,
    total_pages: 2,
    has_next_page: true,
    has_prev_page: false
  });

  // 20. Deleted task handled gracefully on page 2
  const page2 = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userA },
    query: { page: '2', limit: '2' }
  });
  assert.equal(page2.body.sessions[0]._id, s2);
  assert.equal(page2.body.sessions[0].task_title, null);
  assert.equal(page2.body.sessions[0].task_deleted, true);
  assert.equal(page2.body.sessions[0].can_edit, true);
  assert.equal(page2.body.sessions[0].can_delete, true);
  assert.equal(page2.body.sessions[1]._id, s1);
  assert.equal(page2.body.sessions[1].task_title, 'Backend API');

  // 3. Filtering by task_id, status, from/to
  const filtered = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userA },
    query: {
      task_id: task1,
      status: 'completed',
      from: '2026-12-03T07:00:00.000Z',
      to: '2026-12-03T09:00:00.000Z'
    }
  });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.sessions.length, 1);
  assert.equal(filtered.body.sessions[0]._id, s1);

  // 5. Cross-user task filter returns 404
  const crossTaskHistory = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userA },
    query: { task_id: taskB }
  });
  assert.equal(crossTaskHistory.status, 404);

  // 4. Invalid query parameters return 400
  for (const badQuery of [
    { task_id: 'bad-id' },
    { status: 'invalid' },
    { page: '0' },
    { page: '1.5' },
    { limit: '101' },
    { limit: '0' },
    { from: 'not-a-date' },
    { to: 'not-a-date' },
    { from: '2026-12-04T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z' }
  ]) {
    const r = await invokeHandler(controller.getSessionHistory, {
      user: { _id: userA },
      query: badQuery
    });
    assert.equal(r.status, 400);
  }

  // 19. Empty session history for user with no sessions
  const userEmpty = makeId();
  const emptyHistory = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userEmpty },
    query: {}
  });
  assert.equal(emptyHistory.status, 200);
  assert.deepEqual(emptyHistory.body.sessions, []);
  assert.equal(emptyHistory.body.pagination.total_items, 0);
  assert.equal(emptyHistory.body.pagination.total_pages, 0);

  // 23. DB unavailable returns 503
  const down = await setupTimerHarness({ readyState: 0 });
  const downRes = await invokeHandler(down.controller.getSessionHistory, { user: { _id: userA } });
  assert.equal(downRes.status, 503);
});

test('Phase 4 (5-10, 21-23): Estimated vs actual summary (:taskId) with running, paused, missing & zero estimates, and isolation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T11:00:00.000Z').getTime() });

  const userA = makeId();
  const userB = makeId();
  const taskEstimated = makeId();
  const taskMissingEst = makeId();
  const taskZeroEst = makeId();

  const { controller } = await setupTimerHarness({
    tasks: [
      { _id: taskEstimated, user_id: userA, title: 'Estimated Task', estimated_time: 60 },
      { _id: taskMissingEst, user_id: userA, title: 'No Estimate Task' },
      { _id: taskZeroEst, user_id: userA, title: 'Zero Estimate Task', estimated_time: 0 }
    ],
    sessions: [
      {
        _id: makeId(),
        task_id: taskEstimated,
        user_id: userA,
        start_time: new Date('2026-12-03T09:00:00.000Z'),
        end_time: new Date('2026-12-03T09:20:00.000Z'),
        duration_minutes: 20,
        status: 'completed'
      },
      {
        _id: makeId(),
        task_id: taskEstimated,
        user_id: userA,
        start_time: new Date('2026-12-03T09:40:00.000Z'),
        end_time: new Date('2026-12-03T09:50:15.000Z'),
        duration_minutes: 10.25,
        status: 'paused'
      },
      {
        _id: makeId(),
        task_id: taskEstimated,
        user_id: userA,
        start_time: new Date('2026-12-03T10:45:00.000Z'),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      },
      {
        _id: makeId(),
        task_id: taskZeroEst,
        user_id: userA,
        start_time: new Date('2026-12-03T08:00:00.000Z'),
        end_time: new Date('2026-12-03T08:15:00.000Z'),
        duration_minutes: 15,
        status: 'completed'
      }
    ]
  });

  // 6, 9, 10, 21, 22. Estimated vs actual with completed + paused + single running session
  const estRes = await invokeHandler(controller.getTaskSummary, {
    user: { _id: userA },
    params: { taskId: taskEstimated }
  });
  assert.equal(estRes.status, 200);
  assert.equal(estRes.body.task_title, 'Estimated Task');
  assert.equal(estRes.body.estimated_minutes, 60);
  assert.equal(estRes.body.recorded_minutes, 30.25); // 20 + 10.25 (paused gap excluded)
  assert.equal(estRes.body.running_minutes, 15);
  assert.equal(estRes.body.actual_minutes, 45.25);
  assert.equal(estRes.body.remaining_minutes, 14.75);
  assert.equal(estRes.body.variance_minutes, -14.75);
  assert.ok(Math.abs(estRes.body.percent_used - (45.25 / 60) * 100) < 1e-12);
  assert.equal(estRes.body.completed_session_count, 1);
  assert.equal(estRes.body.is_running, true);
  assert.equal(estRes.body.is_paused, true);

  // 7. Missing estimated_time returns null (never invented)
  const missingRes = await invokeHandler(controller.getTaskSummary, {
    user: { _id: userA },
    params: { taskId: taskMissingEst }
  });
  assert.equal(missingRes.status, 200);
  assert.equal(missingRes.body.estimated_minutes, null);
  assert.equal(missingRes.body.remaining_minutes, null);
  assert.equal(missingRes.body.variance_minutes, null);
  assert.equal(missingRes.body.percent_used, null);

  // 8. Zero estimated_time avoids division by zero
  const zeroRes = await invokeHandler(controller.getTaskSummary, {
    user: { _id: userA },
    params: { taskId: taskZeroEst }
  });
  assert.equal(zeroRes.status, 200);
  assert.equal(zeroRes.body.estimated_minutes, 0);
  assert.equal(zeroRes.body.actual_minutes, 15);
  assert.equal(zeroRes.body.remaining_minutes, 0);
  assert.equal(zeroRes.body.variance_minutes, 15);
  assert.equal(zeroRes.body.percent_used, null);

  // 5. Cross-user task summary returns 404; invalid ID returns 400
  const crossSummary = await invokeHandler(controller.getTaskSummary, {
    user: { _id: userB },
    params: { taskId: taskEstimated }
  });
  assert.equal(crossSummary.status, 404);

  const badIdSummary = await invokeHandler(controller.getTaskSummary, {
    user: { _id: userA },
    params: { taskId: 'not-an-id' }
  });
  assert.equal(badIdSummary.status, 400);

  // 23. DB unavailable returns 503
  const down = await setupTimerHarness({ readyState: 0 });
  const downRes = await invokeHandler(down.controller.getTaskSummary, {
    user: { _id: userA },
    params: { taskId: taskEstimated }
  });
  assert.equal(downRes.status, 503);
});

test('Phase 4 (11-23): Daily & weekly summaries, midnight/week/month/year boundaries, Asia/Kolkata, DST, invalid timezone, deleted tasks', async (t) => {
  // Server clock at 2026-12-04 01:00 UTC
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-04T01:00:00.000Z').getTime() });

  const userId = makeId();
  const otherUserId = makeId();
  const taskA = makeId();
  const deletedTask = makeId();

  const { controller } = await setupTimerHarness({
    tasks: [
      { _id: taskA, user_id: userId, title: 'Analytics Work', estimated_time: 180 }
    ],
    sessions: [
      // Midnight-spanning in Asia/Kolkata:
      // 2026-12-03 23:30 IST = 2026-12-03T18:00:00.000Z
      // 2026-12-04 00:30 IST = 2026-12-03T19:00:00.000Z (30m on Dec 3 IST, 30m on Dec 4 IST)
      {
        _id: makeId(),
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-03T18:00:00.000Z'),
        end_time: new Date('2026-12-03T19:00:00.000Z'),
        duration_minutes: 60,
        status: 'completed'
      },
      // Week & Month spanning (UTC): Sunday 2026-11-29 23:30 UTC -> Monday 2026-11-30 00:30 UTC
      {
        _id: makeId(),
        task_id: deletedTask,
        user_id: userId,
        start_time: new Date('2026-11-29T23:30:00.000Z'),
        end_time: new Date('2026-11-30T00:30:00.000Z'),
        duration_minutes: 60,
        status: 'completed'
      },
      // Year-boundary session (UTC): 2026-12-31 23:45 UTC -> 2027-01-01 00:15 UTC (15m + 15m)
      {
        _id: makeId(),
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-31T23:45:00.000Z'),
        end_time: new Date('2027-01-01T00:15:00.000Z'),
        duration_minutes: 30,
        status: 'completed'
      },
      // Running session on 2026-12-04 00:45 UTC -> serverNow 01:00 UTC (15m running)
      {
        _id: makeId(),
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-04T00:45:00.000Z'),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      },
      // DST Fall-Back in America/New_York on 2026-11-01:
      // 00:30 EDT = 2026-11-01T04:30:00.000Z -> 03:30 EST = 2026-11-01T08:30:00.000Z (240m across repeated 1-2 AM)
      {
        _id: makeId(),
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-11-01T04:30:00.000Z'),
        end_time: new Date('2026-11-01T08:30:00.000Z'),
        duration_minutes: 240,
        status: 'completed'
      },
      // Fractional session in Asia/Kolkata on 2026-12-03 afternoon (15s = 0.25m)
      {
        _id: makeId(),
        task_id: taskA,
        user_id: userId,
        start_time: new Date('2026-12-03T10:00:00.000Z'),
        end_time: new Date('2026-12-03T10:00:15.000Z'),
        duration_minutes: 0.25,
        status: 'paused'
      },
      // Another user's session that must never leak
      {
        _id: makeId(),
        task_id: taskA,
        user_id: otherUserId,
        start_time: new Date('2026-12-03T18:00:00.000Z'),
        end_time: new Date('2026-12-03T20:00:00.000Z'),
        duration_minutes: 120,
        status: 'completed'
      }
    ]
  });

  // 11, 13, 16, 21. Daily summary in Asia/Kolkata for 2026-12-03
  const istDailyDec3 = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2026-12-03', timezone: 'Asia/Kolkata' }
  });
  assert.equal(istDailyDec3.status, 200);
  assert.equal(istDailyDec3.body.timezone, 'Asia/Kolkata');
  assert.equal(istDailyDec3.body.period_start, '2026-12-02T18:30:00.000Z');
  assert.equal(istDailyDec3.body.period_end, '2026-12-03T18:30:00.000Z');
  assert.equal(istDailyDec3.body.total_minutes, 30.25); // 30m (23:30-00:00 IST) + 0.25m fractional
  assert.equal(istDailyDec3.body.daily_breakdown.length, 1);
  assert.equal(istDailyDec3.body.daily_breakdown[0].recorded_minutes, 30.25);
  assert.equal(istDailyDec3.body.daily_breakdown[0].running_minutes, 0);
  assert.equal(istDailyDec3.body.by_task[0].estimate_scope, 'lifetime_task_estimate');

  // Dec 4 IST receives the second 30m + 15m running (00:45-01:00 UTC = 06:15-06:30 IST)
  const istDailyDec4 = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2026-12-04', timezone: 'Asia/Kolkata' }
  });
  assert.equal(istDailyDec4.body.daily_breakdown[0].recorded_minutes, 30);
  assert.equal(istDailyDec4.body.daily_breakdown[0].running_minutes, 15);
  assert.equal(istDailyDec4.body.total_minutes, 45);

  // 12, 14, 15, 20. Weekly summary (Mon 2026-11-30 -> Sun 2026-12-06 UTC, crossing month Nov->Dec!)
  const utcWeekly = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'weekly', date: '2026-12-03', timezone: 'UTC' }
  });
  assert.equal(utcWeekly.status, 200);
  assert.equal(utcWeekly.body.daily_breakdown.length, 7);
  assert.equal(utcWeekly.body.daily_breakdown[0].date, '2026-11-30');
  assert.equal(utcWeekly.body.daily_breakdown[0].total_minutes, 30); // Mon 00:00-00:30 portion only!
  assert.equal(utcWeekly.body.daily_breakdown[1].total_minutes, 0);  // Zero-time day included
  assert.equal(utcWeekly.body.daily_breakdown[3].date, '2026-12-03');
  assert.equal(utcWeekly.body.daily_breakdown[3].total_minutes, 60.25); // 18:00-19:00 UTC + 0.25m
  assert.equal(utcWeekly.body.daily_breakdown[4].date, '2026-12-04');
  assert.equal(utcWeekly.body.daily_breakdown[4].running_minutes, 15);
  assert.equal(utcWeekly.body.total_minutes, 105.25); // 30 + 60.25 + 15
  // Verify deleted task in by_task is handled gracefully
  const deletedEntry = utcWeekly.body.by_task.find((t) => String(t.task_id) === deletedTask);
  assert.ok(deletedEntry);
  assert.equal(deletedEntry.task_title, null);
  assert.equal(deletedEntry.task_deleted, true);
  assert.equal(deletedEntry.actual_minutes_in_period, 30);

  // Prior week (Sun 2026-11-29) receives the first 30m of the week-spanning session
  const priorWeek = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'weekly', date: '2026-11-29', timezone: 'UTC' }
  });
  assert.equal(priorWeek.body.daily_breakdown[6].date, '2026-11-29');
  assert.equal(priorWeek.body.daily_breakdown[6].total_minutes, 30);

  // 15. Year boundary check (Dec 31 2026 vs Jan 1 2027)
  const dec31 = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2026-12-31', timezone: 'UTC' }
  });
  assert.equal(dec31.body.total_minutes, 15);

  const jan1 = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2027-01-01', timezone: 'UTC' }
  });
  assert.equal(jan1.body.total_minutes, 15);

  // 17. DST Fall-Back (25-hour day) & Spring-Forward (23-hour day) in America/New_York
  const nyFallBack = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2026-11-01', timezone: 'America/New_York' }
  });
  assert.equal(nyFallBack.status, 200);
  const fallBackHours = (Date.parse(nyFallBack.body.period_end) - Date.parse(nyFallBack.body.period_start)) / 3600000;
  assert.equal(fallBackHours, 25);
  assert.equal(nyFallBack.body.total_minutes, 240);

  const nySpringForward = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', date: '2026-03-08', timezone: 'America/New_York' }
  });
  const springForwardHours = (Date.parse(nySpringForward.body.period_end) - Date.parse(nySpringForward.body.period_start)) / 3600000;
  assert.equal(springForwardHours, 23);

  // 18 & 4. Invalid timezone, invalid range, and invalid date rejected with 400
  for (const badSummaryQuery of [
    { range: 'daily', timezone: 'Invalid/Timezone' },
    { range: 'daily', timezone: 'UTC+5:30' },
    { range: 'monthly' },
    {},
    { range: 'daily', date: '2026-02-30' },
    { range: 'daily', date: '12-03-2026' }
  ]) {
    const r = await invokeHandler(controller.getTimeSummary, {
      user: { _id: userId },
      query: badSummaryQuery
    });
    assert.equal(r.status, 400);
  }

  // 19. Empty summary for user with no sessions
  const emptySummary = await invokeHandler(controller.getTimeSummary, {
    user: { _id: makeId() },
    query: { range: 'weekly', date: '2026-12-03', timezone: 'Asia/Kolkata' }
  });
  assert.equal(emptySummary.status, 200);
  assert.equal(emptySummary.body.total_minutes, 0);
  assert.equal(emptySummary.body.total_sessions, 0);
  assert.equal(emptySummary.body.daily_breakdown.length, 7);
  assert.deepEqual(emptySummary.body.by_task, []);

  // 23. DB unavailable returns 503
  const down = await setupTimerHarness({ readyState: 0 });
  const downRes = await invokeHandler(down.controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily' }
  });
  assert.equal(downRes.status, 503);
});

test('Phase 5: Task CRUD estimated_time creation, partial update preservation, validation, and timer summary retrieval', async () => {
  await withMockedNpmPackages(async ({ fakeMongoose }) => {
    const taskCtrlPath = path.resolve(__dirname, '../controllers/taskController.js');
    const taskModelPath = path.resolve(__dirname, '../models/Task.js');
    delete require.cache[taskCtrlPath];
    delete require.cache[taskModelPath];

    const userA = makeId();
    const userB = makeId();
    const store = [];

    const TaskStub = require(taskModelPath);
    TaskStub.create = async (payload) => {
      const doc = {
        _id: makeId(),
        description: '',
        status: 'pending',
        priority: 'medium',
        estimated_time: 0,
        created_at: new Date(),
        ...payload
      };
      doc.save = async () => {
        const idx = store.findIndex((t) => String(t._id) === String(doc._id));
        if (idx !== -1) store[idx] = { ...doc };
        return { ...doc };
      };
      store.push(doc);
      return doc;
    };
    TaskStub.findOne = async (filter) => {
      const found = store.find((t) => String(t._id) === String(filter._id) && String(t.user_id) === String(filter.user_id));
      if (!found) return null;
      found.save = async () => {
        const idx = store.findIndex((t) => String(t._id) === String(found._id));
        if (idx !== -1) store[idx] = { ...found };
        return { ...found };
      };
      return found;
    };

    const taskCtrl = require(taskCtrlPath);

    // 1. Create with valid estimated_time
    const created = await invokeHandler(taskCtrl.createTask, {
      user: { _id: userA },
      body: { title: 'Write Phase 5', estimated_time: 45.5 }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.estimated_time, 45.5);

    // 2. Create with omitted estimated_time defaults cleanly without error
    const createdDefault = await invokeHandler(taskCtrl.createTask, {
      user: { _id: userA },
      body: { title: 'Default Estimate' }
    });
    assert.equal(createdDefault.status, 201);
    assert.equal(createdDefault.body.estimated_time, 0);

    // 3. Reject invalid estimated_time values on create
    for (const badEst of [-1, NaN, Infinity, -Infinity, '30', null, true, {}]) {
      const badCreate = await invokeHandler(taskCtrl.createTask, {
        user: { _id: userA },
        body: { title: 'Bad Estimate', estimated_time: badEst }
      });
      assert.equal(badCreate.status, 400);
    }

    // 4. Update title ONLY (omit estimated_time) -> preserves existing 45.5!
    const updatedTitleOnly = await invokeHandler(taskCtrl.updateTask, {
      user: { _id: userA },
      params: { id: created.body._id },
      body: { title: 'Write Phase 5 Revised' }
    });
    assert.equal(updatedTitleOnly.status, 200);
    assert.equal(updatedTitleOnly.body.title, 'Write Phase 5 Revised');
    assert.equal(updatedTitleOnly.body.estimated_time, 45.5);

    // 5. Update estimated_time explicitly and retrieve via getTaskById
    const updatedEstimate = await invokeHandler(taskCtrl.updateTask, {
      user: { _id: userA },
      params: { id: created.body._id },
      body: { estimated_time: 90 }
    });
    assert.equal(updatedEstimate.status, 200);
    assert.equal(updatedEstimate.body.estimated_time, 90);

    const fetched = await invokeHandler(taskCtrl.getTaskById, {
      user: { _id: userA },
      params: { id: created.body._id }
    });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.estimated_time, 90);

    // 6. Reject invalid estimated_time on update & cross-user update (404)
    const badUpdate = await invokeHandler(taskCtrl.updateTask, {
      user: { _id: userA },
      params: { id: created.body._id },
      body: { estimated_time: -10 }
    });
    assert.equal(badUpdate.status, 400);

    const crossUpdate = await invokeHandler(taskCtrl.updateTask, {
      user: { _id: userB },
      params: { id: created.body._id },
      body: { estimated_time: 10 }
    });
    assert.equal(crossUpdate.status, 404);

    // 7. Timer summary reflects updated estimated_time
    const { createTimerController } = require(path.resolve(__dirname, '../controllers/timerController.js'));
    const timerCtrl = createTimerController({
      mongoose: fakeMongoose,
      Task: {
        findOne: async (f) => store.find((t) => String(t._id) === String(f._id) && String(t.user_id) === String(f.user_id)) || null
      },
      TimeSession: createInMemoryModel([
        {
          _id: makeId(),
          task_id: created.body._id,
          user_id: userA,
          start_time: new Date('2026-12-03T10:00:00.000Z'),
          end_time: new Date('2026-12-03T10:30:00.000Z'),
          duration_minutes: 30,
          status: 'completed'
        }
      ])
    });

    const summaryRes = await invokeHandler(timerCtrl.getTaskSummary, {
      user: { _id: userA },
      params: { taskId: created.body._id }
    });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.estimated_minutes, 90);
    assert.equal(summaryRes.body.actual_minutes, 30);
    assert.equal(summaryRes.body.remaining_minutes, 60);
  });
});

test('Phase 5: Duplicate-key error (11000) in startTimer translates to HTTP 409 with active_session', async () => {
  const userId = makeId();
  const taskId = makeId();
  const existingRunningId = makeId();

  const { controller, TimeSessionModel } = await setupTimerHarness({
    tasks: [{ _id: taskId, user_id: userId, title: 'Race Task' }]
  });

  // Simulate another instance inserting a running session between findOne and create (triggering Mongo 11000)
  const originalFindOne = TimeSessionModel.findOne.bind(TimeSessionModel);
  TimeSessionModel.create = async () => {
    const err = new Error('E11000 duplicate key error collection');
    err.code = 11000;
    throw err;
  };
  TimeSessionModel.findOne = async (filter) => {
    if (filter.status === 'running' && TimeSessionModel._docs().length === 0) {
      // First check sees none, then insert conflict occurs and second lookup returns winner
      TimeSessionModel._docs().push({
        _id: existingRunningId,
        task_id: taskId,
        user_id: userId,
        start_time: new Date(),
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      });
      return null;
    }
    return originalFindOne(filter);
  };

  const res = await invokeHandler(controller.startTimer, {
    user: { _id: userId },
    body: { task_id: taskId }
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.active_session._id, existingRunningId);
});

test('Phase 6 regression: Reject Express 5 simple-parser NoSQL keys and unsupported query parameters with 400', async () => {
  const userId = makeId();
  const { controller } = await setupTimerHarness();

  const histNoSql = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userId },
    query: { 'status[$ne]': 'running' }
  });
  assert.equal(histNoSql.status, 400);

  const histUnknown = await invokeHandler(controller.getSessionHistory, {
    user: { _id: userId },
    query: { unknownParam: '1' }
  });
  assert.equal(histUnknown.status, 400);

  const sumNoSql = await invokeHandler(controller.getTimeSummary, {
    user: { _id: userId },
    query: { range: 'daily', 'timezone[$gt]': '' }
  });
  assert.equal(sumNoSql.status, 400);
});
