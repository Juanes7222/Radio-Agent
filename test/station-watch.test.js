import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

// Keep test logs out of the service's rotated log files.
process.env.LOG_DIR = join(process.env.TEMP ?? '.', 'radio-agent-test-logs');

const { readAirStatus, createStationWatcher } = await import('../src/stream/station-watch.js');

const liveStation = (playlistSource, streamerName = 'En Vivo') => ({
    live: { is_live: true, streamer_name: streamerName },
    now_playing: { playlist_source: playlistSource },
});

test('a live source is on air even when now_playing still shows the AutoDJ song', () => {
    assert.deepEqual(readAirStatus(liveStation('songs'), 'En Vivo'), {
        airing: true,
        reason: null,
        recoverable: false,
    });
});

test('a missing live source is off air and recoverable', () => {
    assert.deepEqual(
        readAirStatus({ live: { is_live: false, streamer_name: '' } }, 'En Vivo'),
        {
            airing: false,
            reason: 'la emisora no tiene tu fuente en vivo',
            recoverable: true,
        },
    );
});

test('another streamer is reported but never fought for the mount', () => {
    const status = readAirStatus(liveStation('live', 'Otra Persona'), 'En Vivo');

    assert.equal(status.airing, false);
    assert.equal(status.recoverable, false);
    assert.match(status.reason, /Otra Persona/);
});

test('four consecutive off-air polls trigger exactly one recovery', async () => {
    const calls = [];
    const offAir = { live: { is_live: false, streamer_name: '' } };
    const watcher = createStationWatcher({
        baseUrl: 'http://station.test',
        streamerUser: 'En Vivo',
        fetchStationImpl: async () => offAir,
        onOffAir: reason => calls.push(reason),
    });

    await watcher.poll();
    await watcher.poll();
    await watcher.poll();
    assert.deepEqual(calls, [], 'three polls are not enough');

    await watcher.poll();
    assert.deepEqual(calls, ['la emisora no tiene tu fuente en vivo']);

    await watcher.poll();
    assert.equal(calls.length, 1, 'one recovery per off-air streak');
});

test('a confirming poll resets the off-air streak', async () => {
    const calls = [];
    const responses = [
        { live: { is_live: false } },
        { live: { is_live: false } },
        liveStation('songs'),
        { live: { is_live: false } },
        { live: { is_live: false } },
    ];
    let index = 0;

    const watcher = createStationWatcher({
        baseUrl: 'http://station.test',
        streamerUser: 'En Vivo',
        fetchStationImpl: async () => responses[index++],
        onOffAir: reason => calls.push(reason),
    });

    for (let i = 0; i < responses.length; i += 1) await watcher.poll();

    assert.deepEqual(calls, [], 'the streak restarted after the confirming poll');
});

test('another source on air does not trigger a reconnect', async () => {
    const calls = [];
    const other = liveStation('live', 'Otra Persona');
    const watcher = createStationWatcher({
        baseUrl: 'http://station.test',
        streamerUser: 'En Vivo',
        fetchStationImpl: async () => other,
        onOffAir: reason => calls.push(reason),
    });

    await watcher.poll();
    await watcher.poll();
    await watcher.poll();
    await watcher.poll();
    await watcher.poll();

    assert.deepEqual(calls, []);
});

test('an unreachable station is unknown, never a false alarm', async () => {
    const calls = [];
    const watcher = createStationWatcher({
        baseUrl: 'http://station.test',
        streamerUser: 'En Vivo',
        fetchStationImpl: async () => { throw new Error('timeout'); },
        onOffAir: reason => calls.push(reason),
    });

    await watcher.poll();
    await watcher.poll();
    await watcher.poll();

    assert.deepEqual(calls, []);
    assert.deepEqual(watcher.snapshot(), { airing: null, reason: null });
});
