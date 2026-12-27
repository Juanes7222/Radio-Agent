import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { HttpError } from '../http-error.js';
import { logger } from '../logger.js';
import { getSettings } from '../settings.js';
import { CODECS, buildArgs, classifyFailure, lastMeaningfulLine, logSettings, resolveMount } from './ffmpeg.js';
import { SourceError, createSourceClient } from './source-client.js';
import { createStationWatcher } from './station-watch.js';

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const STOP_GRACE_MS = 2000;
const STABLE_AFTER_MS = 30000;
// A capture device can be slow to wake (Bluetooth microphones especially).
// No source is connected until ffmpeg produces real audio, so the harbour
// cannot time out while the encoder is still starting.
const STARTUP_TIMEOUT_MS = 60000;
// A capture that stays alive but produces far less audio than the configured
// bitrate is not usable: Liquidsoap starves and falls back to the AutoDJ.
const THROUGHPUT_WINDOW_MS = 15000;
const MIN_THROUGHPUT_RATIO = 0.1;
const LOW_THROUGHPUT_WINDOWS = 2;
// Audio produced while the source handshake completes. Bounded so a slow
// handshake never turns into an unbounded memory buffer or stale audio.
const MAX_PENDING_BYTES = 64 * 1024;

let child = null;
let source = null;
let state = 'idle';
let detail = null;
let attempts = 0;
let retryTimer = null;
let stableTimer = null;
let startupTimer = null;
let healthTimer = null;
let healthLastBytes = 0;
let healthLastAt = 0;
let lowThroughputWindows = 0;
let pendingChunks = [];
let pendingBytes = 0;
let connecting = false;
let firstAudioAt = null;
let startedAt = null;
let liveAt = null;
let stderrTail = [];
let stopping = false;
let runId = 0;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function stopHealthWatch() {
    clearInterval(healthTimer);
    healthTimer = null;
    lowThroughputWindows = 0;
}

function clearPendingAudio() {
    pendingChunks = [];
    pendingBytes = 0;
    connecting = false;
}

/** Keeps only the newest audio while the source connection is being opened. */
function keepPending(chunk) {
    pendingChunks.push(chunk);
    pendingBytes += chunk.length;
    while (pendingBytes > MAX_PENDING_BYTES && pendingChunks.length > 1) {
        pendingBytes -= pendingChunks.shift().length;
    }
}

const stationWatcher = createStationWatcher({
    baseUrl: config.stationStatusUrl,
    // Read at poll time: the panel can change the source user at runtime.
    streamerUser: () => config.azuracast.sourceUser,
    onOffAir: reason => {
        // Only recover when the station has no live source at all. Another
        // streamer on the mount must never be kicked by an automatic retry.
        if (state !== 'live' || !source) return;

        logger.warn(`station reports the live audio is off air (${reason}); restarting the encoder`);
        // This run was on air once, so it is not a configuration error: give
        // it a fresh retry budget and try the whole pipeline again.
        attempts = 0;
        abortRun(runId, `la emisora no confirma el audio en vivo: ${reason}`, { fatal: false });
    },
});

function setState(next, nextDetail = null) {
    state = next;
    detail = nextDetail;
}

export function isActive() {
    return state === 'starting' || state === 'live' || state === 'reconnecting';
}

function onStderr(chunk) {
    const lines = chunk.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length === 0) return;
    stderrTail = [...stderrTail, ...lines].slice(-20);
}

/**
 * The stderr tail is the only evidence ffmpeg leaves about why a run ended, so
 * a drop without it cannot be diagnosed afterwards.
 */
function logStderrTail(context) {
    const lines = stderrTail.filter(Boolean).slice(-5);
    if (lines.length === 0) return;
    logger.warn(`${context} — ffmpeg stderr: ${lines.join(' | ')}`);
}

function describeSource(clientStats) {
    if (!clientStats) return 'no source connection';
    return `sent ${clientStats.bytesSent} bytes (${clientStats.kbps} kbps) in ${Math.round(clientStats.elapsedMs / 1000)}s`;
}

function closeSource() {
    const active = source;
    source = null;
    try { active?.close(); } catch { /* already gone */ }
}

function clearRunTimers() {
    clearTimeout(retryTimer);
    clearTimeout(stableTimer);
    clearTimeout(startupTimer);
    retryTimer = null;
    stableTimer = null;
    startupTimer = null;
    stopHealthWatch();
    clearPendingAudio();
}

function markLive() {
    if (state === 'live') return;

    setState('live');
    liveAt = Date.now();
    logger.info(`stream is live (${Math.round((liveAt - startedAt) / 100) / 10}s)`);
    stationWatcher.start();
    startHealthWatch();

    // A stream that stayed up for a while has proven itself: give it a fresh
    // retry count so the status keeps reflecting recent failures.
    clearTimeout(stableTimer);
    stableTimer = setTimeout(() => { attempts = 0; }, STABLE_AFTER_MS);
    stableTimer.unref?.();
}

function startHealthWatch() {
    stopHealthWatch();

    const stats = source?.stats();
    healthLastBytes = stats?.bytesSent ?? 0;
    healthLastAt = Date.now();

    healthTimer = setInterval(checkHealth, THROUGHPUT_WINDOW_MS);
    healthTimer.unref?.();
}

/**
 * Liquidsoap drops back to the AutoDJ when a source stops delivering close to
 * real time, but it can leave the slow source connected. Comparing the bytes
 * actually written against the configured bitrate catches that stall even when
 * the socket never closes.
 */
function checkHealth() {
    if (state !== 'live' || !source) return;

    const stats = source.stats();
    if (!stats.ready) return; // the source close handler takes care of this

    const now = Date.now();
    const elapsed = now - healthLastAt;
    if (elapsed <= 0) return;

    const expected = getSettings().bitrateKbps;
    const kbps = ((stats.bytesSent - healthLastBytes) * 8) / elapsed;
    healthLastBytes = stats.bytesSent;
    healthLastAt = now;

    if (kbps >= expected * MIN_THROUGHPUT_RATIO) {
        lowThroughputWindows = 0;
        return;
    }

    lowThroughputWindows += 1;
    if (lowThroughputWindows < LOW_THROUGHPUT_WINDOWS) return;

    lowThroughputWindows = 0;
    abortRun(
        runId,
        `el audio se está enviando a ${Math.round(kbps)} kbps (esperado ~${expected}); la captura se quedó atascada`,
        { fatal: false },
    );
}

function markDropped(message) {
    if (state === 'live') setState('reconnecting', message);
}

/**
 * Ends the current run and decides what happens next: a hard failure stops and
 * reports, a transient one backs off and restarts the whole pipeline.
 */
function finishRun(message, { fatal }) {
    clearTimeout(stableTimer);
    stableTimer = null;
    liveAt = null;
    stationWatcher.stop();
    stopHealthWatch();
    clearPendingAudio();

    if (fatal) {
        attempts = 0;
        setState('error', message);
        logger.error(`stream stopped: ${message}`);
        return;
    }

    attempts += 1;
    const waitMs = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 5), RETRY_MAX_MS);
    setState('reconnecting', message);
    logger.warn(`stream dropped (${message}); retry ${attempts} in ${waitMs}ms`);

    retryTimer = setTimeout(() => {
        retryTimer = null;
        spawnFfmpeg();
    }, waitMs);
    retryTimer.unref?.();
}

/** Tears the current run down without letting its exit handler schedule a retry. */
function abortRun(run, message, { fatal }) {
    if (run !== runId) return;

    const clientStats = source?.stats();
    closeSource();
    clearTimeout(startupTimer);
    startupTimer = null;
    stopHealthWatch();
    clearPendingAudio();

    logStderrTail(`run stopped: ${message} (source: ${describeSource(clientStats)})`);

    const spawned = child;
    child = null; // makes handleExit() ignore this exit
    if (spawned) {
        spawned.stdout?.removeAllListeners('data');
        try { spawned.kill('SIGKILL'); } catch { /* already gone */ }
    }

    stderrTail = [];
    finishRun(message, { fatal });
}

async function connectSource(run, settings) {
    if (!config.azuracast.host || !config.azuracast.sourcePassword) {
        abortRun(run, 'faltan AZURACAST_HOST o AZURACAST_SOURCE_PASSWORD en el .env del agente', { fatal: true });
        return;
    }

    const client = createSourceClient({
        host: config.azuracast.host,
        port: config.azuracast.port,
        mount: resolveMount(settings),
        user: config.azuracast.sourceUser,
        password: config.azuracast.sourcePassword,
        contentType: CODECS[settings.codec].contentType,
        useTls: config.azuracast.tls,
        name: config.azuracast.streamName,
        genre: config.azuracast.genre,
        website: config.azuracast.website,
        isPublic: config.azuracast.isPublic,
    });

    try {
        await client.open();
    } catch (error) {
        const fatal = error instanceof SourceError ? error.fatal : true;
        abortRun(run, error.message ?? String(error), { fatal });
        return;
    }

    if (run !== runId || child === null || stopping) {
        // A newer run (or a stop) happened while connecting. Never leave a
        // source registered on the harbour without an encoder behind it.
        connecting = false;
        try { client.close(); } catch { /* already gone */ }
        return;
    }

    source = client;
    connecting = false;
    logger.info(`source connected to ${config.azuracast.host}:${config.azuracast.port}${resolveMount(settings)}`);

    client.onClose(() => {
        if (run !== runId || source !== client) return;
        if (stopping) return;
        closeSource();
        markDropped('el servidor cerró la conexión');
        abortRun(run, 'el servidor cerró la conexión', { fatal: false });
    });

    // Audio produced during the handshake is flushed now: ffmpeg never had to
    // stop capturing, and the harbour starts receiving data immediately.
    const pending = pendingChunks;
    clearPendingAudio();
    for (const chunk of pending) client.write(chunk);
    if (pending.length > 0 && state === 'starting') markLive();
}

function spawnFfmpeg() {
    const settings = getSettings();

    let args;
    try {
        args = buildArgs(settings);
    } catch (error) {
        setState('error', `Configuración inválida: ${error.message}`);
        return;
    }

    const run = ++runId;
    if (attempts === 0) logSettings(settings);

    stopping = false;
    setState('starting');
    startedAt = Date.now();
    liveAt = null;
    firstAudioAt = null;
    stderrTail = [];
    clearPendingAudio();

    const spawned = spawn(config.ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    child = spawned;
    spawned.stderr.setEncoding('utf8');
    spawned.stderr.on('data', onStderr);

    spawned.stdout.on('data', chunk => {
        if (run !== runId) return;

        if (firstAudioAt === null) {
            firstAudioAt = Date.now();
            clearTimeout(startupTimer);
            startupTimer = null;
        }

        if (source) {
            source.write(chunk);
            if (state === 'starting') markLive();
            return;
        }

        // Nothing is connected yet: keep capturing and buffer only the most
        // recent audio. The source is opened once real audio exists, so the
        // harbour never waits on a silent encoder.
        keepPending(chunk);
        if (!connecting) {
            connecting = true;
            void connectSource(run, settings);
        }
    });

    // A device that never produces audio would otherwise stay "starting"
    // forever. Retry with backoff instead of leaving the panel spinning.
    startupTimer = setTimeout(() => {
        if (run !== runId || firstAudioAt !== null) return;
        abortRun(
            run,
            `ffmpeg no entregó audio en ${STARTUP_TIMEOUT_MS / 1000}s (revisá el dispositivo "${settings.device}")`,
            { fatal: false },
        );
    }, STARTUP_TIMEOUT_MS);
    startupTimer.unref?.();

    spawned.on('error', error => {
        if (child === spawned) child = null;
        const message = error.code === 'ENOENT'
            ? `ffmpeg no está instalado o FFMPEG_PATH apunta mal ("${config.ffmpegPath}")`
            : error.message;
        abortRun(run, message, { fatal: true });
    });

    spawned.on('exit', (code, signal) => handleExit(spawned, code, signal));
}

function handleExit(exited, code, signal) {
    if (child !== exited) return; // superseded, aborted or stopped

    child = null;
    closeSource();
    clearTimeout(stableTimer);
    clearTimeout(startupTimer);
    stableTimer = null;
    startupTimer = null;
    stopHealthWatch();
    clearPendingAudio();
    liveAt = null;

    const tail = stderrTail.join('\n');
    const wasStopping = stopping;
    stopping = false;

    if (wasStopping) {
        stderrTail = [];
        setState('idle');
        return;
    }

    const { fatal, reason } = classifyFailure(tail);
    const message = reason ?? (lastMeaningfulLine(tail) || `ffmpeg terminó (código ${code ?? signal})`);

    logStderrTail(`ffmpeg exited (code ${code ?? signal}): ${message}`);
    stderrTail = [];

    finishRun(message, { fatal });
}

function requireTargetConfig() {
    if (!config.azuracast.host) {
        throw new HttpError(400, 'Falta AZURACAST_HOST en el .env del agente');
    }
    if (!config.azuracast.sourcePassword) {
        throw new HttpError(400, 'Falta AZURACAST_SOURCE_PASSWORD en el .env del agente');
    }
}

export async function startEngine() {
    if (isActive()) return statusEngine();

    const settings = getSettings();
    if (!settings.device) {
        throw new HttpError(400, 'Elegí un dispositivo de audio antes de transmitir');
    }

    requireTargetConfig();
    buildArgs(settings); // surface argument errors before spawning anything

    attempts = 0;
    spawnFfmpeg();
    return statusEngine();
}

export async function stopEngine() {
    clearRunTimers();
    stationWatcher.stop();
    attempts = 0;

    const active = child;
    if (!active) {
        stopping = false;
        closeSource();
        setState('idle');
        return statusEngine();
    }

    stopping = true;
    closeSource();

    const exited = new Promise(resolve => active.once('exit', resolve));
    active.kill('SIGTERM');
    await Promise.race([exited, delay(STOP_GRACE_MS)]);

    if (active.exitCode === null && active.signalCode === null) {
        try { active.kill('SIGKILL'); } catch { /* already gone */ }
        await Promise.race([exited, delay(500)]);
    }

    if (child === active) {
        child = null;
        setState('idle');
    }
    stopping = false;
    return statusEngine();
}

export function statusEngine() {
    const settings = getSettings();
    const clientStats = source?.stats();
    const air = state === 'live' ? stationWatcher.snapshot() : { airing: null, reason: null };

    return {
        engine: 'ffmpeg',
        state,
        active: isActive(),
        live: state === 'live',
        // A live stream that the station is not airing is reported as such:
        // sending bytes is not the same thing as being on air.
        detail: air.airing === false ? air.reason : detail,
        airing: air.airing,
        device: settings.device,
        codec: settings.codec,
        bitrateKbps: settings.bitrateKbps,
        channels: settings.channels,
        sampleRate: settings.sampleRate,
        gainDb: settings.gainDb,
        mount: resolveMount(settings),
        target: config.azuracast.host
            ? `${config.azuracast.host}:${config.azuracast.port}${resolveMount(settings)}`
            : null,
        configured: Boolean(config.azuracast.host && config.azuracast.sourcePassword),
        uptimeMs: liveAt ? Date.now() - liveAt : 0,
        attempts,
        pid: child?.pid ?? null,
        source: {
            connected: Boolean(clientStats?.ready),
            bytesSent: clientStats?.bytesSent ?? 0,
            kbps: clientStats?.kbps ?? 0,
        },
    };
}

/** Used by the fatal handlers: neither process may outlive the agent. */
export function shutdownEngine() {
    clearRunTimers();
    stationWatcher.stop();
    closeSource();

    if (child) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        child = null;
    }
    setState('idle');
}
