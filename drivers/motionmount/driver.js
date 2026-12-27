'use strict';

const { Driver } = require('homey');

const MOTION_MOUNT_LOCAL_NAME = "Vogel's MotionMount";

class MotionMountDriver extends Driver {

  async onInit() {
    this.homey.flow.getActionCard('move_to_preset')
      .registerRunListener(async ({ device, preset }) => device.moveToPreset(preset.id))
      .registerArgumentAutocompleteListener('preset', async (query, { device }) => device.getPresets()
        .filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()))
        .map(({ id, name }) => ({ id, name })));
    this.homey.flow.getActionCard('move_to_position')
      .registerRunListener(async ({ device, extension, turn }) => device.moveTo({ extension, turn }));
  }

  async onPairListDevices() {
    const advertisements = await this.homey.ble.discover();

    return advertisements
      .filter(({ localName }) => localName === MOTION_MOUNT_LOCAL_NAME)
      .map(({ localName, uuid }) => ({
        name: localName,
        data: { id: uuid },
        store: { peripheralUuid: uuid },
      }));
  }

}

module.exports = MotionMountDriver;
