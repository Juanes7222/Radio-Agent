import { logger } from '../logger.js';

const POLL_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;
// A single negative answer proves nothing: the station takes a few seconds to
// switch to the live input. Two in a row is already a real state.
const NEGATIVE_POLLS_BEFORE_REPORT = 2;
// A live source that the station is not airing needs a reconnect, but only
// after the station has had time to switch inputs (AzuraCast can take ~20s).
const NEGATIVE_POLLS_BEFORE_RECOVERY = 4;

function normalize(value) {
    return String(value ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

async function fetchStation(baseUrl) {
    const response = await fetch(`${baseUrl}/api/nowplaying`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`the station answered ${response.status}`);

    const body = await response.json();
    // AzuraCast returns a bare station when the instance hosts only one.
    return Array.isArray(body) ? body[0] ?? null : body;
}

/**
 * Whether the station is airing the audio this agent sends.
 *
 * `live.is_live` is the only authoritative signal. AzuraCast keeps reporting
 * the AutoDJ's current song in `now_playing` while a live source that sends no
 * track metadata is connected, so `playlist_source` can say "songs" even when
 * the live audio is on air. Using it here produced false "AutoDJ" alarms.
 */
export function readAirStatus(station, streamerUser) {
    if (station?.live?.is_live !== true) {
        return {
            airing: false,
            reason: 'la emisora no tiene tu fuente en vivo',
            // No live source at all: the encoder should reconnect. Another
            // streamer is a different story: never fight it for the mount.
            recoverable: true,
        };
    }

    const reported = normalize(station?.live?.streamer_name);
    const ours = normalize(streamerUser);
    if (reported && ours && reported !== ours) {
        return {
            airing: false,
            reason: `otra fuente está al aire: ${station.live.streamer_name}`,
            recoverable: false,
        };
    }

    return { airing: true, reason: null, recoverable: false };
}

/**
 * Polls the station while a stream is live and exposes the verdict. Verification
 * is advisory: when the station cannot be read the answer is `null`, never a
 * false alarm. Sustained off-air reports are handed to `onOffAir` so the engine
 * can reconnect instead of streaming into a mount the station is not mixing.
 */
export function createStationWatcher({
    baseUrl,
    streamerUser,
    onOffAir = null,
    fetchStationImpl = fetchStation,
    intervalMs = POLL_INTERVAL_MS,
}) {
    let timer = null;
    let polling = false;
    let airing = null;
    let reason = null;
    let negativePolls = 0;
    let recoveryNotified = false;

    const currentStreamer = () => (typeof streamerUser === 'function' ? streamerUser() : streamerUser);

    async function poll() {
        try {
            const status = readAirStatus(await fetchStationImpl(baseUrl), currentStreamer());
            negativePolls = status.airing ? 0 : negativePolls + 1;
            if (status.airing) recoveryNotified = false;

            if (status.airing || negativePolls >= NEGATIVE_POLLS_BEFORE_REPORT) {
                if (status.airing !== airing) {
                    logger.info(status.airing
                        ? 'station confirms the live audio is on air'
                        : `station says the live audio is not on air: ${status.reason}`);
                }
                airing = status.airing;
                reason = status.reason;
            }

            if (
                !status.airing
                && status.recoverable
                && negativePolls >= NEGATIVE_POLLS_BEFORE_RECOVERY
                && !recoveryNotified
                && onOffAir
            ) {
                recoveryNotified = true;
                onOffAir(status.reason);
            }
        } catch (error) {
            // Not knowing is not a problem: only a contradicting answer is.
            if (airing !== null) logger.warn(`station air check failed: ${error.message}`);
            airing = null;
            reason = null;
            negativePolls = 0;
            recoveryNotified = false;
        }
    }

    async function tick() {
        if (!polling) return;
        await poll();
    }

    return {
        start() {
            if (!baseUrl || polling) return;
            polling = true;
            void tick();
            timer = setInterval(tick, intervalMs);
            timer.unref?.();
        },

        stop() {
            polling = false;
            clearInterval(timer);
            timer = null;
            airing = null;
            reason = null;
            negativePolls = 0;
            recoveryNotified = false;
        },

        /** Deterministic single check, used by tests. */
        poll,

        /** { airing: true | false | null, reason: string | null } */
        snapshot() {
            return { airing, reason };
        },
    };
}
