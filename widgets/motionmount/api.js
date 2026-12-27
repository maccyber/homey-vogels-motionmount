'use strict';

const getMounts = (homey) => homey.drivers.getDriver('motionmount').getDevices();

const getMount = (homey, id) => {
  const mount = getMounts(homey).find((device) => device.getData().id === id);
  if (!mount) throw new Error('MotionMount not found');
  return mount;
};

module.exports = {
  async getMounts({ homey }) {
    return getMounts(homey).map((device) => {
      device.refresh(true);
      return device.getPosition();
    });
  },

  async setPosition({ homey, body }) {
    const { id, extension, turn } = body;
    if (!Number.isFinite(extension) || !Number.isFinite(turn)) throw new Error('Invalid position');
    const mount = getMount(homey, id);
    await mount.moveTo({ extension, turn });
    return mount.getPosition();
  },

  async setPreset({ homey, body }) {
    const mount = getMount(homey, body.id);
    await mount.moveToPreset(body.preset);
    return mount.getPosition();
  },

  async savePreset({ homey, body }) {
    const mount = getMount(homey, body.id);
    await mount.savePreset(body.name);
    return mount.getPosition();
  },

  async deletePreset({ homey, query }) {
    const mount = getMount(homey, query.id);
    await mount.deletePreset(query.preset);
    return mount.getPosition();
  },
};
