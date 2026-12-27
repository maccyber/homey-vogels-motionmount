'use strict';

const { Device } = require('homey');

const SERVICE_UUID = '3e6fe65ded7811e4895e00026fd5c52c';
// Values are signed 16-bit integers, big endian
const EXTENSION_UUID = 'c005fa0006514800b000000000000000'; // Read
const TURN_UUID = 'c005fa0106514800b000000000000000'; // Read
const TARGET_UUID = 'c005fa2106514800b000000000000000'; // Write extension and turn

const SLIDER_DEBOUNCE_MS = 750;
// Homey gives up on a command after 10 seconds, so answer before that and finish in the background
const RESPONSE_TIMEOUT_MS = 8000;
// Connecting takes about 3 seconds, so stay connected for a while. The Vogel's app can't connect meanwhile.
const IDLE_DISCONNECT_MS = 2 * 60 * 1000;
// Picks up moves made with the remote control or the Vogel's app
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
// The mount reports where it is, not where it's going, so wait until it has arrived
const SETTLE_MS = 45 * 1000;
const TOLERANCE = 2;
const MAX_SAVED = 10;
const MAX_NAME_LENGTH = 30;

// "left" and "right" can be overridden in the device settings
const PRESETS = {
  wall: { extension: 0, turn: 0 },
  left: { extension: 41, turn: 33 },
  right: { extension: 50, turn: -45 },
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));

const isClose = (a, b) => Math.abs(a.extension - b.extension) <= TOLERANCE && Math.abs(a.turn - b.turn) <= TOLERANCE;

const findByUuid = (items, uuid) => {
  const item = items.find((candidate) => candidate.uuid === uuid);
  if (!item) throw new Error(`Not found on MotionMount: ${uuid}`);
  return item;
};

class MotionMountDevice extends Device {

  async onInit() {
    this.queue = Promise.resolve();
    this.lastMove = 0;
    this.lastMoveAt = 0;
    await this.addSliders();
    this.confirmed = this.getPosition();

    this.registerCapabilityListener('list', async (preset) => this.moveToPreset(preset));
    this.registerMultipleCapabilityListener(
      ['mount_extension', 'mount_turn'],
      async (values) => {
        const { extension, turn } = this.getPosition();
        await this.moveTo({
          extension: values.mount_extension ?? extension,
          turn: values.mount_turn ?? turn,
        });
      },
      SLIDER_DEBOUNCE_MS,
    );

    this.homey.setInterval(() => this.refresh(), REFRESH_INTERVAL_MS);
    this.refresh();
  }

  async onUninit() {
    await this.disconnect();
  }

  // Devices paired before v1.1.0 only have the "list" capability
  async addSliders() {
    if (this.hasCapability('mount_turn')) return;

    await this.addCapability('mount_extension');
    await this.addCapability('mount_turn');

    const preset = this.getCapabilityValue('list');
    if (preset) await this.setPosition(this.getPreset(preset), preset);
  }

  /** Positions saved by the user: { id, name, extension, turn } */
  getSaved() {
    return this.getStoreValue('saved') ?? [];
  }

  getPresets() {
    const builtIn = Object.keys(PRESETS).map((id) => ({ id, name: this.homey.__(`widget.${id}`) }));
    return [...builtIn, ...this.getSaved()];
  }

  getPreset(preset) {
    if (!Object.hasOwn(PRESETS, preset)) {
      const saved = this.getSaved().find(({ id }) => id === preset);
      if (!saved) throw new Error(this.homey.__('error.notFound'));
      return saved;
    }

    const { extension, turn } = PRESETS[preset];
    // Settings can be missing on devices paired before v1.1.0
    return {
      extension: this.getSetting(`${preset}_extension`) ?? extension,
      turn: this.getSetting(`${preset}_turn`) ?? turn,
    };
  }

  /** Saves the current position. An existing position with the same name is replaced. */
  async savePreset(input) {
    const name = String(input ?? '').trim().slice(0, MAX_NAME_LENGTH);
    if (!name) throw new Error(this.homey.__('error.name'));

    const id = `saved:${name.toLowerCase()}`;
    const { extension, turn } = this.getPosition();
    const saved = this.getSaved();
    const exists = saved.some((preset) => preset.id === id);
    if (!exists && saved.length >= MAX_SAVED) throw new Error(this.homey.__('error.full'));

    const entry = {
      id, name, extension, turn,
    };
    await this.setSaved(exists ? saved.map((preset) => (preset.id === id ? entry : preset)) : [...saved, entry]);
  }

  async deletePreset(id) {
    await this.setSaved(this.getSaved().filter((preset) => preset.id !== id));
  }

  async setSaved(saved) {
    await this.setStoreValue('saved', saved);
    this.homey.api.realtime('position', this.getPosition());
  }

  getPosition() {
    return {
      id: this.getData().id,
      name: this.getName(),
      extension: this.getCapabilityValue('mount_extension') ?? 0,
      turn: this.getCapabilityValue('mount_turn') ?? 0,
      preset: this.getCapabilityValue('list'),
      saved: this.getSaved(),
    };
  }

  async setPosition({ extension, turn }, preset) {
    await this.setCapabilityValue('mount_extension', extension);
    await this.setCapabilityValue('mount_turn', turn);
    await this.setCapabilityValue('list', preset);
    this.homey.api.realtime('position', this.getPosition());
  }

  async moveToPreset(preset) {
    // The picker only knows the built-in presets
    await this.moveTo(this.getPreset(preset), Object.hasOwn(PRESETS, preset) ? preset : null);
  }

  /**
   * @param {object} position
   * @param {number} position.extension Distance from the wall, 0 to 100
   * @param {number} position.turn -100 (right) to 100 (left)
   * @param {string|null} preset Preset shown in the picker, null for a custom position
   */
  async moveTo({ extension, turn }, preset = null) {
    const target = { extension: clamp(extension, 0, 100), turn: clamp(turn, -100, 100) };

    this.lastMoveAt = Date.now();
    // Show the target at once. It is reverted if the move fails.
    await this.setPosition(target, preset);

    const move = this.runMove(target, preset);
    move.catch(() => {}); // It can fail after the response timeout
    await Promise.race([
      move,
      new Promise((resolve) => {
        this.homey.setTimeout(resolve, RESPONSE_TIMEOUT_MS);
      }),
    ]);
  }

  async runMove(target, preset) {
    this.lastMove += 1;
    const id = this.lastMove;
    const isLatest = () => id === this.lastMove;

    try {
      // One at a time, and only the latest when several are waiting
      await this.enqueue(async () => {
        if (!isLatest()) return;
        await this.writePosition(target);
        this.confirmed = { ...target, preset };
        this.lastMoveAt = Date.now();
        this.homey.clearTimeout(this.settleTimer);
        this.settleTimer = this.homey.setTimeout(() => this.refresh(), SETTLE_MS);
      });
      if (isLatest()) await this.unsetWarning();
    } catch (error) {
      if (isLatest()) {
        await this.setPosition(this.confirmed, this.confirmed.preset);
        await this.setWarning(error.message);
      }
      throw error;
    }
  }

  enqueue(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Reads where the mount actually is.
   * @param {boolean} stayConnected Makes the next move start right away
   */
  async refresh(stayConnected = false) {
    try {
      await this.enqueue(async () => {
        const wasConnected = this.isConnected();
        await this.connect();
        try {
          await this.readPosition();
        } finally {
          if (!wasConnected && !stayConnected) await this.disconnect();
        }
      });
    } catch (error) {
      this.error('Could not read the position', error);
    }
  }

  async readPosition() {
    const isMoving = () => Date.now() - this.lastMoveAt < SETTLE_MS;
    if (isMoving()) return;

    const extension = await findByUuid(this.characteristics, EXTENSION_UUID).read();
    const turn = await findByUuid(this.characteristics, TURN_UUID).read();
    const actual = {
      extension: clamp(extension.readInt16BE(0), 0, 100),
      turn: clamp(turn.readInt16BE(0), -100, 100),
    };
    // A move can have been requested while reading
    if (isMoving() || isClose(actual, this.getPosition())) return;

    const preset = Object.keys(PRESETS).find((id) => isClose(actual, this.getPreset(id))) ?? null;
    this.confirmed = { ...actual, preset };
    await this.setPosition(actual, preset);
  }

  async writePosition({ extension, turn }) {
    const data = Buffer.alloc(4);
    data.writeInt16BE(extension, 0);
    data.writeInt16BE(turn, 2);

    try {
      await this.sendToMount(data);
    } catch (error) {
      this.error('Move failed, retrying with a new connection', error);
      await this.disconnect();
      await this.sendToMount(data);
    }
  }

  async sendToMount(data) {
    await this.connect();
    await findByUuid(this.characteristics, TARGET_UUID).write(data);
  }

  isConnected() {
    return Boolean(this.characteristics && this.peripheral?.isConnected);
  }

  async connect() {
    this.homey.clearTimeout(this.idleTimer);
    this.idleTimer = this.homey.setTimeout(() => this.enqueue(() => this.disconnect()), IDLE_DISCONNECT_MS);
    if (this.isConnected()) return;

    this.characteristics = null;
    const advertisement = await this.homey.ble.find(this.getStoreValue('peripheralUuid'));
    this.peripheral = await advertisement.connect();
    const service = findByUuid(await this.peripheral.discoverServices(), SERVICE_UUID);
    this.characteristics = await service.discoverCharacteristics();
  }

  async disconnect() {
    this.homey.clearTimeout(this.idleTimer);
    this.characteristics = null;
    if (!this.peripheral?.isConnected) return;
    await this.peripheral.disconnect().catch((error) => this.error('Disconnect failed', error));
  }

}

module.exports = MotionMountDevice;
