'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

// The "homey" module only exists on a Homey
const load = Module._load;
Module._load = (name, ...args) => (name === 'homey' ? { Device: class {} } : load(name, ...args));

const MotionMountDevice = require('../drivers/motionmount/device');
const api = require('../widgets/motionmount/api');

function createMount({ failures = 0, settings = {}, values = {} } = {}) {
  const calls = {
    writes: [], attempts: 0, finds: 0, connects: 0, disconnects: 0, realtime: [], warnings: [], timers: [],
  };
  const store = { peripheralUuid: 'mount' };
  const actual = { extension: 0, turn: 0 };
  const reader = (uuid, key) => ({
    uuid,
    read: async () => {
      const data = Buffer.alloc(2);
      data.writeInt16BE(actual[key]);
      return data;
    },
  });
  const characteristic = {
    uuid: 'c005fa2106514800b000000000000000',
    write: async (data) => {
      calls.attempts++;
      if (calls.attempts <= failures) throw new Error('BLE failure');
      calls.writes.push(data.toString('hex'));
    },
  };
  const service = {
    uuid: '3e6fe65ded7811e4895e00026fd5c52c',
    discoverCharacteristics: async () => [
      reader('c005fa0006514800b000000000000000', 'extension'),
      reader('c005fa0106514800b000000000000000', 'turn'),
      characteristic,
    ],
  };
  const peripheral = {
    isConnected: false,
    connect: async () => {
      calls.connects++;
      peripheral.isConnected = true;
      return peripheral;
    },
    discoverServices: async () => [service],
    disconnect: async () => {
      calls.disconnects++;
      peripheral.isConnected = false;
    },
  };
  const device = Object.assign(new MotionMountDevice(), {
    queue: Promise.resolve(),
    lastMove: 0,
    lastMoveAt: 0,
    confirmed: { extension: 0, turn: 0, preset: 'wall' },
    setWarning: async (message) => calls.warnings.push(message),
    unsetWarning: async () => {},
    log() {},
    error() {},
    getData: () => ({ id: 'mount' }),
    getName: () => 'TV',
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getSetting: (key) => settings[key],
    getCapabilityValue: (key) => values[key],
    setCapabilityValue: async (key, value) => {
      values[key] = value;
    },
    hasCapability: (key) => key in values,
    addCapability: async (key) => {
      values[key] = null;
    },
    registerCapabilityListener() {},
    registerMultipleCapabilityListener: (keys, listener) => {
      calls.moveSliders = listener;
    },
    homey: {
      __: (key) => key,
      api: { realtime: (event, data) => calls.realtime.push([event, data]) },
      setTimeout: (callback, ms) => calls.timers.push({ callback, ms }),
      clearTimeout() {},
      setInterval() {},
      ble: {
        find: async () => {
          calls.finds++;
          await calls.search;
          return { connect: peripheral.connect };
        },
      },
    },
  });
  const homey = { drivers: { getDriver: () => ({ getDevices: () => [device] }) } };
  return {
    actual, calls, values, device, homey,
  };
}

test('presets send the same bytes as v1.0.2', async () => {
  const { device, calls } = createMount();
  for (const preset of ['wall', 'right', 'left']) await device.moveToPreset(preset);
  assert.deepEqual(calls.writes, ['00000000', '0032ffd3', '00290021']);
  assert.deepEqual([calls.finds, calls.connects], [1, 1]);
});

test('presets can be overridden in the settings', async () => {
  const { device, calls } = createMount({ settings: { left_extension: 10, left_turn: 0 } });
  await device.moveToPreset('left');
  assert.deepEqual(calls.writes, ['000a0000']);
});

test('upgrading from v1.0.2 keeps the last position without moving the mount', async () => {
  const {
    device, calls, values, actual,
  } = createMount({ values: { list: 'right' } });
  Object.assign(actual, { extension: 50, turn: -45 });
  await device.onInit();
  await device.queue;
  assert.deepEqual(values, { list: 'right', mount_extension: 50, mount_turn: -45 });
  assert.deepEqual(calls.writes, []);
});

test('moving one slider keeps the other', async () => {
  const { device, calls, actual } = createMount({ values: { list: 'right', mount_extension: 50, mount_turn: -45 } });
  Object.assign(actual, { extension: 50, turn: -45 });
  await device.onInit();
  await calls.moveSliders({ mount_extension: 60 });
  assert.deepEqual(calls.writes, ['003cffd3']);
});

test('retries once with a new connection', async () => {
  const { device, calls } = createMount({ failures: 1 });
  await device.moveToPreset('wall');
  assert.deepEqual([calls.attempts, calls.disconnects, calls.finds], [2, 1, 2]);
});

test('a failed move is reported, reverts the state and does not block the next', async () => {
  const { device, calls, values } = createMount({ failures: 2 });
  await assert.rejects(device.moveToPreset('left'), /BLE failure/);
  assert.deepEqual(values, { mount_extension: 0, mount_turn: 0, list: 'wall' });
  assert.deepEqual(calls.warnings, ['BLE failure']);
  await device.moveToPreset('wall');
  assert.deepEqual(calls.writes, ['00000000']);
});

test('positions are clamped', async () => {
  const { device, values } = createMount();
  await device.moveTo({ extension: 150, turn: -150 });
  assert.deepEqual(values, { mount_extension: 100, mount_turn: -100, list: null });
});

test('widget API moves the mount and reports its position', async () => {
  const { homey, calls } = createMount();
  const expected = {
    id: 'mount', name: 'TV', extension: 10, turn: 5, preset: null, saved: [],
  };
  assert.deepEqual(await api.setPosition({ homey, body: { id: 'mount', extension: 10, turn: 5 } }), expected);
  assert.deepEqual(await api.getMounts({ homey }), [expected]);
  assert.deepEqual(calls.realtime, [['position', expected]]);
  assert.equal(calls.finds, 1);
  await assert.rejects(api.setPosition({ homey, body: { id: 'mount', extension: null, turn: 5 } }), /Invalid/);
  await assert.rejects(api.setPreset({ homey, body: { id: 'other', preset: 'wall' } }), /not found/);
});

test('positions can be saved, used, replaced and deleted', async () => {
  const { homey, device, calls } = createMount();
  await device.moveTo({ extension: 60, turn: 20 });
  await api.savePreset({ homey, body: { id: 'mount', name: ' Sofa ' } });
  assert.deepEqual(device.getPresets().map(({ name }) => name), ['widget.wall', 'widget.left', 'widget.right', 'Sofa']);

  await device.moveToPreset('wall');
  await device.moveToPreset('saved:sofa');
  assert.deepEqual(calls.writes, ['003c0014', '00000000', '003c0014']);
  assert.equal(device.getPosition().preset, null);

  await device.moveTo({ extension: 30, turn: 0 });
  await device.savePreset('SOFA');
  assert.deepEqual(device.getSaved(), [{
    id: 'saved:sofa', name: 'SOFA', extension: 30, turn: 0,
  }]);

  const position = await api.deletePreset({ homey, query: { id: 'mount', preset: 'saved:sofa' } });
  assert.deepEqual(position.saved, []);
  await assert.rejects(device.moveToPreset('saved:sofa'), /notFound/);
});

test('saving needs a name and stops at ten positions', async () => {
  const { device } = createMount();
  await assert.rejects(device.savePreset('  '), /error.name/);
  for (let i = 0; i < 10; i++) await device.savePreset(`Position ${i}`);
  await assert.rejects(device.savePreset('One more'), /error.full/);
  await device.savePreset('Position 3');
  assert.equal(device.getSaved().length, 10);
});

test('disconnects when idle and connects again for the next move', async () => {
  const { device, calls } = createMount();
  await device.moveToPreset('left');
  await calls.timers.find(({ ms }) => ms === 120000).callback();
  assert.equal(calls.disconnects, 1);
  await device.moveToPreset('wall');
  assert.deepEqual([calls.finds, calls.connects], [2, 2]);
});

test('a slow search answers in time, and only the latest waiting move is sent', async () => {
  const { device, calls, values } = createMount();
  let found;
  calls.search = new Promise((resolve) => {
    found = resolve;
  });
  const first = device.moveToPreset('left');
  await new Promise(setImmediate);
  const second = device.moveToPreset('right');
  const third = device.moveToPreset('wall');
  await new Promise(setImmediate);
  assert.equal(values.list, 'wall');

  calls.timers.filter(({ ms }) => ms === 8000).forEach(({ callback }) => callback());
  await Promise.all([first, second, third]);
  assert.deepEqual(calls.writes, []);

  found();
  await device.queue;
  assert.deepEqual(calls.writes, ['00290021', '00000000']);
});

test('shows moves made with the remote control and disconnects again', async () => {
  const {
    device, values, actual, calls,
  } = createMount({ values: { list: 'wall', mount_extension: 0, mount_turn: 0 } });
  Object.assign(actual, { extension: 30, turn: -10 });
  await device.refresh();
  assert.deepEqual(values, { list: null, mount_extension: 30, mount_turn: -10 });
  assert.equal(calls.disconnects, 1);

  Object.assign(actual, { extension: 42, turn: 32 });
  await device.refresh(true);
  assert.equal(values.list, 'left');
  assert.equal(calls.disconnects, 1);
});

test('small deviations and the position during a move are ignored', async () => {
  const { device, values, actual } = createMount();
  await device.moveToPreset('left');
  Object.assign(actual, { extension: 5, turn: 3 });
  await device.refresh();
  assert.equal(values.mount_extension, 41);

  device.lastMoveAt = 0;
  Object.assign(actual, { extension: 40, turn: 34 });
  await device.refresh();
  assert.deepEqual(values, { list: 'left', mount_extension: 41, mount_turn: 33 });
});

test('a failed read keeps the position and does not block moves', async () => {
  const {
    device, values, actual, calls,
  } = createMount();
  actual.extension = 99999; // Makes the fake read throw
  await device.refresh();
  assert.deepEqual(values, {});
  await device.moveToPreset('wall');
  assert.deepEqual(calls.writes, ['00000000']);
});
