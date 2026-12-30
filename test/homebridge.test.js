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

test('MagicOccupancy with a 2.2.4 configuration', async t => {
    const { sensor, switches, occupied, switchOn, advance } = await loadAccessory(t, {
        statefulSwitchesCount: 2,
        triggerSwitchesCount: 1,
        motionSwitchesCount: 1,
        statefulStayOnSwitchesCount: 1,
        triggerStayOnSwitchesCount: 1,
        motionStayOnSwitchesCount: 1,
        createMasterShutoff: true,
        stayOccupiedDelay: 60,
    });
    const delay = sensor.getCharacteristic('Post-Activity Timeout Delay');
    const remaining = sensor.getCharacteristic('Time Remaining');

    await t.test('keeps the original switch identities and writable timers', () => {
        assert.deepEqual(switches.map(service => service.subtype), [
            'Hall Master Shutoff', 'Hall Main Stateful 0', 'Hall Main Stateful 1',
            'Hall Main Trigger 0', 'Hall Main Motion 0', 'Hall StayOn Stateful 0',
            'Hall StayOn Trigger 0', 'Hall StayOn Motion 0',
        ]);
        assert.equal(delay.UUID, '2100006D-0000-1000-8000-0026BB765291');
        assert.equal(remaining.UUID, '2000006D-0000-1000-8000-0026BB765291');
        for (const timer of [delay, remaining]) {
            assert.deepEqual(timer.props.perms, ['pr', 'pw', 'ev']);
            assert.equal(timer.props.unit, 'seconds');
            assert.equal(timer.props.format, 'uint64');
            assert.equal(timer.props.maxValue, 3600);
        }
        assert.equal(delay.value, 60);
        assert.equal(remaining.value, 0);
    });

    await t.test('stay-on holds existing occupancy until the edited delay expires', async () => {
        const manual = switchOn('Main Stateful 0');
        const hold = switchOn('StayOn Stateful 0');
        await delay.handleSetRequest(5);
        await hold.handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 0);
        await manual.handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 1);
        assert.equal(remaining.value, 5);
        await manual.handleSetRequest(false);
        await advance(6000);
        assert.equal(occupied.value, 1);
        await hold.handleSetRequest(false);
        await advance(20);
        await advance(2000);
        assert.equal(remaining.value, 3);
        assert.equal(occupied.value, 1);
        await advance(3000);
        assert.equal(occupied.value, 0);
        assert.equal(remaining.value, 0);
    });

    await t.test('master shutoff clears an active motion switch', async () => {
        const motion = switchOn('Main Motion 0');
        await motion.handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 1);
        await switchOn('Master Shutoff').handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 0);
        assert.equal(motion.value, false);
        assert.equal(remaining.value, 0);
    });

    await t.test('a trigger resets itself and writing zero cancels the countdown', async () => {
        const trigger = switchOn('Main Trigger 0');
        await trigger.handleSetRequest(true);
        await advance(20);
        assert.equal(occupied.value, 1);
        await advance(2000);
        await advance(20);
        assert.equal(trigger.value, false);
        assert.equal(occupied.value, 1);
        await remaining.handleSetRequest(0);
        await advance(20);
        assert.equal(occupied.value, 0);
    });
});
