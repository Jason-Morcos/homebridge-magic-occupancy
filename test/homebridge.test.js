'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

async function loadAccessory(t, config) {
    // Resolve the server next to Homebridge's entry point (lib in v1, dist in v2).
    // Only run discovery and accessory loading. Never publish a bridge on the network.
    const entry = pathToFileURL(require.resolve('homebridge'));
    const { User } = await import(new URL('user.js', entry));
    const { Server } = await import(new URL('server.js', entry));
    const storage = mkdtempSync(join(tmpdir(), 'magic-occupancy-'));
    t.after(() => rmSync(storage, { recursive: true, force: true }));
    User.setStoragePath(storage);
    writeFileSync(User.configPath(), JSON.stringify({
        bridge: { name: 'Test Bridge', pin: '389-42-161' },
        accessories: [{ accessory: 'MagicOccupancy', name: 'Hall', ...config }],
    }));

    const server = new Server({
        strictPluginResolution: true,
        customPluginPath: join(__dirname, '..'),
    });
    await server.pluginManager.initializeInstalledPlugins();
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
    server.loadAccessories();
    const { bridgedAccessories } = server.bridgeService.bridge;
    assert.equal(bridgedAccessories.length, 1);
    const [accessory] = bridgedAccessories;
    const { Service, Characteristic, uuid } = server.api.hap;
    assert.equal(accessory.UUID, uuid.generate('MagicOccupancy:Hall'));
    const sensor = accessory.getService(Service.OccupancySensor);
    const occupied = sensor.getCharacteristic(Characteristic.OccupancyDetected);
    const switches = accessory.services.filter(service => service.UUID === Service.Switch.UUID);
    function switchOn(name) {
        return accessory.getServiceById(Service.Switch, 'Hall ' + name).getCharacteristic(Characteristic.On);
    }
    // Flush HAP's asynchronous characteristic updates after each clock advance.
    async function advance(ms) {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
    }
    await advance(20);
    return { sensor, switches, occupied, switchOn, advance };
}

test('MagicOccupancy with named switches', async t => {
    const { sensor, switches, occupied, switchOn, advance } = await loadAccessory(t, {
        lightSwitchesNames: 'Light',
        statefulSwitchesNames: 'Manual, Fan',
        triggerSwitchesNames: 'Motion',
        statefulStayOnSwitchesNames: 'Hold',
        triggerStayOnSwitchesNames: 'Extend',
        createMasterShutoff: true,
        stayOccupiedDelay: 5,
    });
    const delay = sensor.getCharacteristic('Post-Activity Timeout Delay');
    const remaining = sensor.getCharacteristic('Time Remaining');
    const manual = switchOn('Manual');
    const light = switchOn('Light');

    await t.test('registers switches and read-only timers', () => {
        assert.deepEqual(switches.map(service => service.subtype), [
            'Hall Light', 'Hall Manual', 'Hall Fan', 'Hall Motion',
            'Hall Hold', 'Hall Extend', 'Hall Master Shutoff',
        ]);
        assert.equal(delay.UUID.toUpperCase(), '94A765C6-E114-11EB-BA80-0242AC130004');
        assert.equal(remaining.UUID, '2000006D-0000-1000-8000-0026BB765291');
        for (const timer of [delay, remaining]) {
            assert.deepEqual(timer.props.perms, ['pr', 'ev']);
            assert.equal(timer.props.unit, 'seconds');
            assert.equal(timer.props.format, 'uint32');
        }
        assert.equal(delay.value, 5);
        assert.equal(remaining.value, 0);
        assert.equal(occupied.value, 0);
    });

    await t.test('stay-on only holds existing occupancy and lights follow the delay', async () => {
        const hold = switchOn('Hold');
        await hold.handleSetRequest(true);
        await advance(200);
        assert.equal(occupied.value, 0);
        await manual.handleSetRequest(true);
        await advance(200);
        assert.equal(occupied.value, 1);
        assert.equal(light.value, true);
        await manual.handleSetRequest(false);
        await advance(200);
        await advance(6000);
        assert.equal(occupied.value, 1);
        await hold.handleSetRequest(false);
        await advance(200);
        await advance(2000);
        assert.equal(occupied.value, 1);
        assert.equal(remaining.value, 3);
        await advance(3000);
        assert.equal(occupied.value, 0);
        assert.equal(remaining.value, 0);
        assert.equal(light.value, false);
    });

    await t.test('a trigger resets itself and master shutoff clears active switches', async () => {
        const motion = switchOn('Motion');
        await motion.handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 1);
        assert.equal(motion.value, true);
        await advance(1000);
        assert.equal(motion.value, false);
        assert.equal(occupied.value, 1);
        await manual.handleSetRequest(true);
        await advance(200);
        await switchOn('Master Shutoff').handleSetRequest(true);
        await advance(200);
        assert.equal(occupied.value, 0);
        assert.equal(manual.value, false);
        assert.equal(light.value, false);
        assert.equal(remaining.value, 0);
    });
});
