const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const SimpliSafe3 = require('../../dist/simplisafe').default;
const { SimpliSafe3AuthenticationManager } = require('../../dist/lib/authManager');
const LiveKitStreamingDelegate = require('../../dist/lib/liveKitStreamingDelegate').default;
const StreamingDelegate = require('../../dist/lib/streamingDelegate').default;

function makeLog() {
    return Object.assign(() => {}, {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {}
    });
}

function makeApi() {
    return {
        hap: {
            SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
            H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
            H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
            AudioStreamingCodecType: { OPUS: 2, AAC_ELD: 1 },
            AudioStreamingSamplerate: { KHZ_16: 16 },
            CameraController: class {
                constructor(opts) {
                    this.opts = opts;
                }
                forceStopStreamingSession() {}
            }
        }
    };
}

function makeLiveKitDelegate(overrides = {}) {
    const ss3Camera = {
        name: 'Back Yard',
        ffmpegPath: 'ffmpeg',
        simplisafe: {
            subId: 'sub-42',
            isBlocked: false,
            nextAttempt: 0,
            getSubscription: async () => {
                throw new Error('getSubscription should not be called when subId is cached');
            },
            setRateLimitHandler: () => {}
        },
        authManager: {
            accessToken: 'tok-1',
            isAuthenticated: () => true,
            refreshCredentials: async () => {}
        },
        log: makeLog(),
        api: makeApi(),
        cameraOptions: {},
        cameraDetails: {
            uuid: 'cam-uuid-1',
            model: 'SSOBCM4',
            supportedFeatures: { battery: true },
            currentState: { batteryCharging: false, webrtcProvider: 'MIST' },
            cameraSettings: { cameraName: 'Back Yard', pictureQuality: '1080p', admin: { fps: 20, bitRate: 1500 } }
        },
        debug: false,
        ...overrides
    };
    return new LiveKitStreamingDelegate(ss3Camera);
}

test('SimpliSafe3 coalesces concurrent getSubscription calls into a single request', async () => {
    let calls = 0;
    const authManager = { isAuthenticated: () => true, on: () => {}, accessToken: 'tok', tokenType: 'Bearer' };
    const ss = new SimpliSafe3(15000, authManager, os.tmpdir(), makeLog(), false);
    ss.subId = '12345';
    ss.request = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { subscription: { sid: '12345', location: { system: { cameras: [] } } } };
    };

    const results = await Promise.all([
        ss.getSubscription(),
        ss.getSubscription(),
        ss.getSubscription(),
        ss.getSubscription()
    ]);
    assert.equal(calls, 1);
    assert.equal(results.length, 4);
    assert.equal(results[0].sid, '12345');
});

test('SimpliSafe3 does not cache rejected getSubscription promises', async () => {
    let calls = 0;
    const authManager = { isAuthenticated: () => true, on: () => {}, accessToken: 'tok', tokenType: 'Bearer' };
    const ss = new SimpliSafe3(15000, authManager, os.tmpdir(), makeLog(), false);
    ss.subId = '12345';
    ss.request = async () => {
        calls++;
        if (calls === 1) throw new Error('transient');
        return { subscription: { sid: '12345' } };
    };

    await assert.rejects(() => ss.getSubscription(), /transient/);
    const sub = await ss.getSubscription();
    assert.equal(calls, 2);
    assert.equal(sub.sid, '12345');
});

test('SimpliSafe3 resetRateLimitHandler wakes a backed-off event socket immediately', () => {
    const authManager = { isAuthenticated: () => true, on: () => {}, accessToken: 'tok', tokenType: 'Bearer' };
    const ss = new SimpliSafe3(15000, authManager, os.tmpdir(), makeLog(), false);
    let reconnectTriggered = 0;
    ss.startListening = async () => {
        reconnectTriggered++;
    };

    ss.nSocketConnectFailures = 5;
    ss.handleSocketConnectionFailure();
    assert.equal(ss.isAwaitingSocketReconnect, true);
    assert.ok(ss.socketReconnectTimerID);

    ss.resetRateLimitHandler();
    assert.equal(ss.isAwaitingSocketReconnect, false);
    assert.equal(ss.nSocketConnectFailures, 0);
    assert.equal(reconnectTriggered, 1);
});

test('authManager.refreshCredentials deduplicates concurrent refreshes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss3-auth-lock-'));
    try {
        const auth = new SimpliSafe3AuthenticationManager(dir, makeLog(), false);
        let calls = 0;
        auth._doRefreshCredentials = async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 20));
        };

        await Promise.all([auth.refreshCredentials(), auth.refreshCredentials(), auth.refreshCredentials()]);
        assert.equal(calls, 1);
        assert.equal(auth.refreshPromise, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('LiveKitStreamingDelegate coalesces concurrent snapshot requests into one capture', async () => {
    const delegate = makeLiveKitDelegate();
    let captures = 0;
    delegate._captureSnapshotFromLiveKit = async () => {
        captures++;
        await new Promise((r) => setTimeout(r, 30));
        return Buffer.from('jpeg-bytes');
    };

    const req = { width: 640, height: 360 };
    const snap = () => new Promise((resolve, reject) => delegate.handleSnapshotRequest(req, (e, b) => (e ? reject(e) : resolve(b))));
    const results = await Promise.all([snap(), snap(), snap(), snap()]);

    assert.equal(captures, 1);
    assert.equal(results.length, 4);
    assert.deepEqual(results[0], Buffer.from('jpeg-bytes'));
});

test('LiveKitStreamingDelegate gives a slow camera the whole snapshot budget in one attempt', async () => {
    const delegate = makeLiveKitDelegate();
    const deadlines = [];
    delegate._captureSnapshotFromLiveKit = async (_width, _height, deadline) => {
        deadlines.push(deadline);
        return Buffer.from('jpeg-bytes');
    };

    const start = Date.now();
    await delegate._captureSnapshotWithRetries(640, 360, start, 0);
    assert.deepEqual(deadlines, [start + 24000]);
});

test('LiveKitStreamingDelegate retries a snapshot after a quick error, against the same deadline', async () => {
    const delegate = makeLiveKitDelegate();
    const deadlines = [];
    delegate._captureSnapshotFromLiveKit = async (_width, _height, deadline) => {
        deadlines.push(deadline);
        if (deadlines.length === 1) throw new Error('Failed to get LiveKit token: 502');
        return Buffer.from('jpeg-bytes');
    };

    const start = Date.now();
    const snapshot = await delegate._captureSnapshotWithRetries(640, 360, start, 0);
    assert.deepEqual(snapshot, Buffer.from('jpeg-bytes'));
    assert.deepEqual(deadlines, [start + 24000, start + 24000]);
});

test('LiveKitStreamingDelegate does not retry a snapshot once the budget is spent', async () => {
    const delegate = makeLiveKitDelegate();
    let captures = 0;
    delegate._captureSnapshotFromLiveKit = async () => {
        captures++;
        throw new Error('Snapshot timeout - no frame received within 24s');
    };

    // 22s in: under the 3s a retry needs
    await assert.rejects(
        () => delegate._captureSnapshotWithRetries(640, 360, Date.now() - 22000, 0),
        /no frame received within 24s/
    );
    assert.equal(captures, 1);
});

test('LiveKitStreamingDelegate opens no room when the token used up the snapshot budget', async () => {
    const delegate = makeLiveKitDelegate();
    delegate._getLiveKitToken = async () => 'lk-jwt';
    await assert.rejects(
        () => delegate._captureSnapshotFromLiveKit(640, 360, Date.now() - 1),
        /no time left after fetching the LiveKit token/
    );
});

test('LiveKitStreamingDelegate reuses active live stream frame for snapshots without opening a second room', async () => {
    const delegate = makeLiveKitDelegate();
    let roomsOpened = 0;
    let encodedFromFrame = 0;
    delegate._captureSnapshotFromLiveKit = async () => {
        roomsOpened++;
        return Buffer.from('should-not-happen');
    };
    delegate._frameToJpeg = async (frame, w, h) => {
        encodedFromFrame++;
        assert.equal(frame.width, 1920);
        assert.equal(w, 640);
        assert.equal(h, 360);
        return Buffer.from('active-stream-jpeg');
    };

    delegate.ongoingSessions['sess-1'] = {
        lastFrame: { width: 1920, height: 1080, data: new Uint8Array(16) },
        lastFrameTime: Date.now()
    };

    const buf = await new Promise((resolve, reject) =>
        delegate.handleSnapshotRequest({ width: 640, height: 360 }, (e, b) => (e ? reject(e) : resolve(b)))
    );

    assert.equal(roomsOpened, 0);
    assert.equal(encodedFromFrame, 1);
    assert.deepEqual(buf, Buffer.from('active-stream-jpeg'));
});

test('LiveKitStreamingDelegate._getLiveKitToken uses cached subId and retries once on 401', async () => {
    let refreshed = 0;
    const authHeaders = [];
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
        authHeaders.push(opts.headers.Authorization);
        assert.match(url, /\/v2\/cameras\/cam-uuid-1\/sub-42\/live-view$/);
        assert.ok(opts.signal);
        if (authHeaders.length === 1) {
            return { ok: false, status: 401 };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ liveKitDetails: { userToken: 'lk-jwt' } })
        };
    };

    try {
        const authManager = {
            accessToken: 'tok-1',
            isAuthenticated: () => true,
            refreshCredentials: async () => {
                refreshed++;
                authManager.accessToken = 'tok-2';
            }
        };
        const delegate = makeLiveKitDelegate({ authManager });
        const token = await delegate._getLiveKitToken();
        assert.equal(token, 'lk-jwt');
        assert.equal(refreshed, 1);
        assert.deepEqual(authHeaders, ['Bearer tok-1', 'Bearer tok-2']);
    } finally {
        global.fetch = origFetch;
    }
});

test('LiveKitStreamingDelegate._buildStreamFfmpegArgs omits scale when source matches output and sets GOP/threads', () => {
    const delegate = makeLiveKitDelegate();
    const sessionInfo = {
        address: '192.168.1.50',
        video_port: 50000,
        video_ssrc: 12345,
        video_srtp: Buffer.alloc(30)
    };

    const sameSizeArgs = delegate._buildStreamFfmpegArgs({
        srcWidth: 1920,
        srcHeight: 1080,
        width: 1920,
        height: 1080,
        fps: 20,
        videoBitrate: 1500,
        mtu: 1316,
        encoder: 'libx264',
        sessionInfo
    });
    assert.ok(!sameSizeArgs.includes('-vf'));
    assert.ok(sameSizeArgs.includes('-threads'));
    assert.ok(sameSizeArgs.includes('-g'));
    assert.equal(sameSizeArgs[sameSizeArgs.indexOf('-s') + 1], '1920x1080');

    const scaledArgs = delegate._buildStreamFfmpegArgs({
        srcWidth: 1920,
        srcHeight: 1080,
        width: 1280,
        height: 720,
        fps: 20,
        videoBitrate: 1500,
        mtu: 1316,
        encoder: 'libx264',
        sessionInfo
    });
    assert.equal(scaledArgs[scaledArgs.indexOf('-vf') + 1], 'scale=1280:720');
});

test('LiveKitStreamingDelegate.updateCameraDetails refreshes TTL when charging state changes', () => {
    const delegate = makeLiveKitDelegate();
    assert.equal(delegate.snapshotCacheTTL, 300000);

    delegate.updateCameraDetails({
        ...delegate.cameraDetails,
        currentState: { batteryCharging: true, webrtcProvider: 'MIST' }
    });
    assert.equal(delegate.snapshotCacheTTL, 60000);

    delegate.cachedSnapshot = Buffer.from('img');
    delegate.snapshotCacheTime = Date.now();
    delegate.invalidateSnapshotCache();
    assert.equal(delegate.snapshotCacheTime, 0);
});

test('StreamingDelegate caches and coalesces Front Door snapshots', async () => {
    const ss3Camera = {
        name: 'Front Door',
        ffmpegPath: 'ffmpeg',
        motionIsTriggered: false,
        isUnsupported: () => false,
        supportsPrivacyShutter: () => false,
        simplisafe: { isBlocked: false, nextAttempt: 0 },
        authManager: { accessToken: 'tok-1' },
        log: makeLog(),
        api: makeApi(),
        cameraOptions: {},
        cameraDetails: {
            uuid: 'doorbell-1',
            model: 'SS002',
            cameraSettings: { cameraName: 'Front Door', pictureQuality: '1080p', admin: { fps: 20, bitRate: 1500 } }
        },
        debug: false
    };
    const delegate = new StreamingDelegate(ss3Camera);
    let fetches = 0;
    delegate._resolveMediaHost = async () => {
        delegate.serverIpAddress = '1.2.3.4';
        return '1.2.3.4';
    };
    delegate._fetchSnapshotWithTimeout = async () => {
        fetches++;
        await new Promise((r) => setTimeout(r, 20));
        return Buffer.from('flv-jpeg');
    };

    const req = { width: 640, height: 360 };
    const snap = () => new Promise((resolve, reject) => delegate.handleSnapshotRequest(req, (e, b) => (e ? reject(e) : resolve(b))));

    // 3 concurrent calls -> 1 fetch
    const firstBatch = await Promise.all([snap(), snap(), snap()]);
    assert.equal(fetches, 1);
    assert.deepEqual(firstBatch[0], Buffer.from('flv-jpeg'));

    // Subsequent call within TTL -> cached (still 1 fetch)
    await snap();
    assert.equal(fetches, 1);

    // Invalidated (e.g. doorbell ring) -> refetches
    delegate.invalidateSnapshotCache();
    await snap();
    assert.equal(fetches, 2);
});
