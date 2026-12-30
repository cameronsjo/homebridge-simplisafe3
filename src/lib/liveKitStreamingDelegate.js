/**
 * LiveKit Streaming Delegate for SimpliSafe Cameras
 *
 * This module handles video streaming for SimpliSafe cameras that use the MIST
 * (LiveKit) WebRTC provider instead of AWS Kinesis Video Streams.
 *
 * SimpliSafe uses two WebRTC providers for outdoor cameras:
 * - KVS (Kinesis Video Streams): Handled by kinesisStreamingDelegate.js
 * - MIST (LiveKit): Handled by this file
 *
 * The provider is determined by cameraDetails.currentState.webrtcProvider
 *
 * LiveKit Connection Flow:
 * 1. Request live-view credentials from SimpliSafe API
 * 2. API returns LiveKit URL and JWT token for the camera's room
 * 3. Connect to LiveKit room using @livekit/rtc-node SDK
 * 4. Subscribe to video track from camera participant
 * 5. Receive I420 (YUV420P) video frames via VideoStream
 * 6. Pipe frames to FFmpeg for transcoding to HomeKit SRTP
 *
 * Key differences from Kinesis:
 * - LiveKit SDK handles all WebRTC complexity (no manual SDP/ICE)
 * - Decoded video frames are received directly (no RTP depacketization needed)
 * - Frames are in I420 format, not H264 NAL units
 */

/*global Buffer, process */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Room, RoomEvent, TrackKind, VideoStream } from '@livekit/rtc-node';
import ip from 'ip';
import { resolveEncoder, encoderArgs } from './videoEncoder';

// SimpliSafe's LiveKit server endpoint
const LIVEKIT_URL = 'wss://livestream.services.simplisafe.com:7880';
const LIVEKIT_TOKEN_TIMEOUT_MS = 10000;
const LIVEKIT_CONNECT_TIMEOUT_MS = 15000;
const SNAPSHOT_ENCODE_TIMEOUT_MS = 10000;
const SNAPSHOT_TOTAL_BUDGET_MS = 24000;
const SNAPSHOT_MAX_ATTEMPTS = 2;
const SNAPSHOT_MIN_RETRY_MS = 3000;
const ACTIVE_FRAME_MAX_AGE_MS = 5000;
const FFMPEG_SIGKILL_DELAY_MS = 2000;

const unsupportedCameraImage = path.resolve(__dirname, '..', 'images', 'unsupportedcamera_snapshot.png');
const unsupportedCameraImageInBytes = fs.readFileSync(unsupportedCameraImage);

/**
 * Streaming delegate for SimpliSafe cameras using LiveKit (MIST provider)
 */
class LiveKitStreamingDelegate {
    constructor(ss3Camera) {
        this.ss3Camera = ss3Camera;
        this.simplisafe = ss3Camera.simplisafe;
        this.log = ss3Camera.log;
        this.api = ss3Camera.api;
        this.cameraOptions = ss3Camera.cameraOptions;
        this.cameraDetails = ss3Camera.cameraDetails;

        this.pendingSessions = {};
        this.ongoingSessions = {};

        // Snapshot cache - extend TTL for battery cameras not plugged in
        this.cachedSnapshot = null;
        this.snapshotCacheTime = 0;
        this.snapshotCacheTTL = this._calculateSnapshotCacheTTL();
        this.snapshotGeneration = 0;
        this.inFlightSnapshot = null;

        const fps = this.cameraDetails.cameraSettings?.admin?.fps || 30;
        const streamingOptions = {
            supportedCryptoSuites: [this.api.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
            video: {
                resolutions: [
                    [320, 240, fps],
                    [320, 240, 15],
                    [320, 180, fps],
                    [320, 180, 15],
                    [480, 360, fps],
                    [480, 270, fps],
                    [640, 480, fps],
                    [640, 360, fps],
                    [1280, 720, fps],
                    [1920, 1080, fps]
                ],
                codec: {
                    profiles: [
                        this.api.hap.H264Profile.BASELINE,
                        this.api.hap.H264Profile.MAIN,
                        this.api.hap.H264Profile.HIGH
                    ],
                    levels: [
                        this.api.hap.H264Level.LEVEL3_1,
                        this.api.hap.H264Level.LEVEL3_2,
                        this.api.hap.H264Level.LEVEL4_0
                    ]
                }
            },
            audio: {
                codecs: [
                    {
                        type: this.api.hap.AudioStreamingCodecType.OPUS,
                        samplerate: this.api.hap.AudioStreamingSamplerate.KHZ_16
                    }
                ]
            }
        };

        const resolution = this.cameraDetails.cameraSettings?.pictureQuality || '1080p';
        const maxSupportedHeight = +resolution.split('p')[0];
        streamingOptions.video.resolutions = streamingOptions.video.resolutions.filter(
            (r) => r[1] <= maxSupportedHeight
        );

        const cameraController = new this.api.hap.CameraController({
            cameraStreamCount: 2,
            delegate: this,
            streamingOptions: streamingOptions
        });

        this.controller = cameraController;

        if (this.ss3Camera.debug) {
            this.log(
                `[LiveKitDelegate] Initialized: camera='${this.cameraDetails.cameraSettings?.cameraName || ss3Camera.name}' model=${this.cameraDetails.model} resolution=${resolution} fps=${fps}`
            );
        }
    }

    invalidateSnapshotCache() {
        this.snapshotGeneration += 1;
        this.snapshotCacheTime = 0;
        this.inFlightSnapshot = null;
    }

    updateCameraDetails(cameraDetails) {
        if (!cameraDetails) return;
        this.cameraDetails = cameraDetails;
        this.snapshotCacheTTL = this._calculateSnapshotCacheTTL();
    }

    _getActiveStreamFrame() {
        const now = Date.now();
        for (const session of Object.values(this.ongoingSessions)) {
            if (session.lastFrame && now - session.lastFrameTime < ACTIVE_FRAME_MAX_AGE_MS) {
                return session.lastFrame;
            }
        }
        return null;
    }

    async handleSnapshotRequest(request, callback) {
        const startTime = Date.now();
        const cameraName = this.cameraDetails.cameraSettings?.cameraName || 'Camera';

        if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
            this.log.error(`[LiveKitDelegate] Snapshot blocked (rate limited) for '${cameraName}'`);
            callback(new Error('Camera snapshot request blocked (rate limited)'));
            return;
        }

        const resolution = `${request.width}x${request.height}`;
        this.log(`[LiveKitDelegate] Snapshot requested for '${cameraName}' at ${resolution}`);

        // Check cache first
        if (this.cachedSnapshot && Date.now() - this.snapshotCacheTime < this.snapshotCacheTTL) {
            const cacheAge = Math.round((Date.now() - this.snapshotCacheTime) / 1000);
            if (this.ss3Camera.debug) {
                this.log(
                    `[LiveKitDelegate] Returning cached snapshot (age: ${cacheAge}s, size: ${Math.round(this.cachedSnapshot.length / 1024)}KB)`
                );
            }
            callback(undefined, this.cachedSnapshot);
            return;
        }

        const gen = this.snapshotGeneration;

        // Reuse the latest frame from an active live stream instead of opening a second room
        const activeFrame = this._getActiveStreamFrame();
        if (activeFrame) {
            try {
                const snapshot = await this._frameToJpeg(activeFrame, request.width, request.height);
                if (this.snapshotGeneration === gen) {
                    this.cachedSnapshot = snapshot;
                    this.snapshotCacheTime = Date.now();
                }
                this.log(
                    `[LiveKitDelegate] Snapshot captured from active stream in ${Date.now() - startTime}ms (size: ${Math.round(snapshot.length / 1024)}KB)`
                );
                callback(undefined, snapshot);
                return;
            } catch (err) {
                if (this.ss3Camera.debug) {
                    this.log(`[LiveKitDelegate] Active-stream snapshot encode failed, falling back: ${err.message}`);
                }
            }
        }

        // Coalesce concurrent snapshot requests within the same cache generation
        if (!this.inFlightSnapshot || this.inFlightSnapshot.gen !== gen) {
            const entry = {
                gen,
                promise: null
            };
            entry.promise = this._captureSnapshotWithRetries(request.width, request.height, startTime, gen).finally(
                () => {
                    if (this.inFlightSnapshot === entry) {
                        this.inFlightSnapshot = null;
                    }
                }
            );
            this.inFlightSnapshot = entry;
        }

        try {
            const snapshot = await this.inFlightSnapshot.promise;
            callback(undefined, snapshot);
        } catch (lastErr) {
            // A stale real frame beats the generic placeholder tile
            if (this.cachedSnapshot) {
                const staleAge = Math.round((Date.now() - this.snapshotCacheTime) / 1000);
                this.log.warn(
                    `[LiveKitDelegate] Snapshot capture failed after ${Date.now() - startTime}ms: ${lastErr.message} (serving stale snapshot, age ${staleAge}s)`
                );
                callback(undefined, this.cachedSnapshot);
                return;
            }

            this.log.error(
                `[LiveKitDelegate] Snapshot capture failed after ${Date.now() - startTime}ms: ${lastErr.message} (using placeholder)`
            );
            callback(undefined, unsupportedCameraImageInBytes);
        }
    }

    async _captureSnapshotWithRetries(width, height, startTime, gen) {
        // Stay within HAP's ~25s snapshot budget. An attempt may use all of it:
        // a sleeping camera can need more than 15s to send its first frame, and
        // giving up early only makes it start over. The second attempt is for
        // errors that come back quickly, never for a timeout.
        const deadline = startTime + SNAPSHOT_TOTAL_BUDGET_MS;
        let lastErr = null;
        for (let attempt = 0; attempt < SNAPSHOT_MAX_ATTEMPTS; attempt++) {
            if (attempt > 0 && deadline - Date.now() < SNAPSHOT_MIN_RETRY_MS) {
                break;
            }
            try {
                if (this.ss3Camera.debug) {
                    this.log(
                        `[LiveKitDelegate] ${attempt === 0 ? 'Cache miss, starting' : 'Retrying'} LiveKit session for snapshot (attempt ${attempt + 1})`
                    );
                }
                const snapshot = await this._captureSnapshotFromLiveKit(width, height, deadline);
                if (this.snapshotGeneration === gen) {
                    this.cachedSnapshot = snapshot;
                    this.snapshotCacheTime = Date.now();
                }
                this.log(
                    `[LiveKitDelegate] Snapshot captured in ${Date.now() - startTime}ms (size: ${Math.round(snapshot.length / 1024)}KB)`
                );
                return snapshot;
            } catch (err) {
                lastErr = err;
            }
        }
        throw lastErr;
    }

    async _captureSnapshotFromLiveKit(width, height, deadline = Date.now() + SNAPSHOT_TOTAL_BUDGET_MS) {
        const startTime = Date.now();
        const token = await this._getLiveKitToken();

        // Fetching the token counts against the deadline too
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) {
            throw new Error('Snapshot timeout - no time left after fetching the LiveKit token');
        }

        return new Promise((resolve, reject) => {
            const room = new Room();
            let resolved = false;

            const timeout = setTimeout(() => {
                if (resolved) return;
                resolved = true;
                // Disconnect so a stalled session doesn't stay attached to the
                // camera (keeps a battery camera awake) after we've given up
                room.disconnect().catch(() => {});
                const waited = Math.round((Date.now() - startTime) / 1000);
                reject(new Error(`Snapshot timeout - no frame received within ${waited}s`));
            }, timeoutMs);

            room.on(RoomEvent.TrackSubscribed, async (track, _publication, _participant) => {
                if (resolved || track.kind !== TrackKind.KIND_VIDEO) return;

                try {
                    const videoStream = new VideoStream(track);

                    // Get first usable frame (skip tiny initialization frames)
                    for await (const event of videoStream) {
                        if (resolved) break;

                        const frame = event.frame;
                        if (this.ss3Camera.debug) {
                            this.log(`[LiveKitDelegate] Snapshot frame: ${frame.width}x${frame.height}`);
                        }

                        // LiveKit may emit tiny placeholder frames (e.g. 2x2) during
                        // WebRTC negotiation before real video arrives. Skip them.
                        if (frame.width < 100 || frame.height < 100) {
                            continue;
                        }

                        // Convert frame to JPEG using FFmpeg
                        const jpeg = await this._frameToJpeg(frame, width, height);

                        if (!resolved) {
                            resolved = true;
                            clearTimeout(timeout);
                            resolve(jpeg);
                            room.disconnect().catch(() => {});
                        }
                        break;
                    }
                } catch (e) {
                    if (!resolved) {
                        resolved = true;
                        clearTimeout(timeout);
                        reject(e);
                        room.disconnect().catch(() => {});
                    }
                }
            });

            room.connect(LIVEKIT_URL, token, { autoSubscribe: true }).catch((err) => {
                if (!resolved) {
                    resolved = true;
                    clearTimeout(timeout);
                    reject(err);
                }
            });
        });
    }

    async _frameToJpeg(frame, targetWidth, targetHeight) {
        return new Promise((resolve, reject) => {
            // LiveKit VideoFrame provides RGBA or I420 data
            const format = frame.type; // e.g., 'I420', 'RGBA'
            const width = frame.width;
            const height = frame.height;

            let inputFormat, pixFmt;
            if (format === 'RGBA' || format === 'BGRA') {
                inputFormat = 'rawvideo';
                pixFmt = format.toLowerCase();
            } else {
                // Default to I420/YUV420P
                inputFormat = 'rawvideo';
                pixFmt = 'yuv420p';
            }

            const ffmpegArgs = [
                '-f',
                inputFormat,
                '-pix_fmt',
                pixFmt,
                '-s',
                `${width}x${height}`,
                '-i',
                'pipe:0',
                '-vframes',
                '1',
                '-vf',
                `scale=${targetWidth}:${targetHeight}`,
                '-f',
                'mjpeg',
                '-q:v',
                '5',
                'pipe:1'
            ];

            const ffmpeg = spawn(this.ss3Camera.ffmpegPath, ffmpegArgs, { env: process.env });
            const chunks = [];
            let settled = false;

            const encodeTimeout = setTimeout(() => {
                if (settled) return;
                settled = true;
                try {
                    ffmpeg.kill('SIGKILL');
                } catch (_e) {
                    // Ignore
                }
                reject(new Error(`FFmpeg snapshot encode timed out after ${SNAPSHOT_ENCODE_TIMEOUT_MS}ms`));
            }, SNAPSHOT_ENCODE_TIMEOUT_MS);

            ffmpeg.stdout.on('data', (chunk) => chunks.push(chunk));
            ffmpeg.stderr.on('data', () => {}); // Ignore stderr
            ffmpeg.stdin.on('error', () => {}); // Guard against EPIPE if ffmpeg exits early

            ffmpeg.on('close', (code) => {
                if (settled) return;
                settled = true;
                clearTimeout(encodeTimeout);
                if (code === 0 && chunks.length > 0) {
                    resolve(Buffer.concat(chunks));
                } else {
                    reject(new Error(`FFmpeg snapshot exited with code ${code}`));
                }
            });

            ffmpeg.on('error', (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(encodeTimeout);
                reject(err);
            });

            // Write frame data
            const buffer = frame.data;
            ffmpeg.stdin.write(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength));
            ffmpeg.stdin.end();
        });
    }

    async _getLiveKitToken() {
        let locationId = this.simplisafe.subId;
        if (!locationId) {
            const subscription = await this.simplisafe.getSubscription();
            locationId = subscription.sid;
        }
        const cameraUuid = this.cameraDetails.uuid;

        if (this.ss3Camera.authManager.isAuthenticated && !this.ss3Camera.authManager.isAuthenticated()) {
            await this.ss3Camera.authManager.refreshCredentials();
        }

        const url = `https://app-hub.prd.aser.simplisafe.com/v2/cameras/${cameraUuid}/${locationId}/live-view`;
        const doFetch = () =>
            fetch(url, {
                headers: { Authorization: `Bearer ${this.ss3Camera.authManager.accessToken}` },
                signal: AbortSignal.timeout(LIVEKIT_TOKEN_TIMEOUT_MS)
            });

        let response = await doFetch();
        if (response.status === 401 && this.ss3Camera.authManager.refreshCredentials) {
            await this.ss3Camera.authManager.refreshCredentials();
            response = await doFetch();
        }

        if (response.status === 403 || response.status === 429) {
            this.simplisafe.setRateLimitHandler?.();
        }

        if (!response.ok) {
            throw new Error(`Failed to get LiveKit token: ${response.status}`);
        }

        const data = await response.json();

        if (!data.liveKitDetails?.userToken) {
            throw new Error('No LiveKit token in response');
        }

        return data.liveKitDetails.userToken;
    }

    async prepareStream(request, callback) {
        const sessionIdentifier = request.sessionID;
        const shortId = sessionIdentifier.substring(0, 8);

        if (this.ss3Camera.debug) {
            this.log(`[LiveKitDelegate] Preparing stream session ${shortId}...`);
            this.log(
                `[LiveKitDelegate] Target: ${request.targetAddress} video=${request.video.port}(mtu:${request.video.mtu || 'default'}) audio=${request.audio.port}`
            );
        }

        const videoInfo = {
            address: request.targetAddress,
            video_port: request.video.port,
            video_srtp: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
            video_ssrc: this.api.hap.CameraController.generateSynchronisationSource(),
            audio_port: request.audio.port,
            audio_srtp: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
            audio_ssrc: this.api.hap.CameraController.generateSynchronisationSource()
        };

        this.pendingSessions[sessionIdentifier] = videoInfo;

        const currentAddress = ip.address('public', request.addressVersion);

        if (this.ss3Camera.debug) {
            this.log(
                `[LiveKitDelegate] Prepared: local=${currentAddress} videoSSRC=${videoInfo.video_ssrc} audioSSRC=${videoInfo.audio_ssrc}`
            );
        }

        const response = {
            address: currentAddress,
            video: {
                port: request.video.port,
                ssrc: videoInfo.video_ssrc,
                srtp_key: request.video.srtp_key,
                srtp_salt: request.video.srtp_salt
            },
            audio: {
                port: request.audio.port,
                ssrc: videoInfo.audio_ssrc,
                srtp_key: request.audio.srtp_key,
                srtp_salt: request.audio.srtp_salt
            }
        };

        if (this.ss3Camera.debug) {
            this.log('[LiveKitDelegate] Stream prepared, waiting for start request');
        }

        callback(undefined, response);
    }

    async handleStreamRequest(request, callback) {
        const sessionIdentifier = request.sessionID;
        const shortId = sessionIdentifier.substring(0, 8);

        switch (request.type) {
        case this.api.hap.StreamRequestTypes.START:
            this.log(`[LiveKitDelegate] Starting stream session ${shortId}...`);
            try {
                await this._startLiveKitStream(sessionIdentifier, request);
                callback();
            } catch (err) {
                callback(err);
            }
            break;

        case this.api.hap.StreamRequestTypes.RECONFIGURE:
            if (this.ss3Camera.debug) {
                this.log(`[LiveKitDelegate] Reconfigure request for session ${shortId}`);
            }
            callback();
            break;

        case this.api.hap.StreamRequestTypes.STOP:
            this.log(`[LiveKitDelegate] Stopping stream session ${shortId}...`);
            await this._stopLiveKitStream(sessionIdentifier);
            callback();
            break;
        }
    }

    _buildStreamFfmpegArgs({ srcWidth, srcHeight, width, height, fps, videoBitrate, mtu, encoder, sessionInfo }) {
        const scaleArgs = srcWidth === width && srcHeight === height ? [] : ['-vf', `scale=${width}:${height}`];
        return [
            '-f',
            'rawvideo',
            '-pix_fmt',
            'yuv420p', // LiveKit VideoFrame is I420/YUV420P
            '-s',
            `${srcWidth}x${srcHeight}`,
            '-r',
            String(fps),
            '-i',
            'pipe:0',

            '-map',
            '0:v',
            ...encoderArgs(encoder),
            '-pix_fmt',
            'yuv420p',
            '-r',
            String(fps),
            '-g',
            String(Math.max(fps * 2, 15)),
            ...scaleArgs,
            '-b:v',
            `${videoBitrate}k`,
            '-bufsize',
            `${2 * videoBitrate}k`,
            '-maxrate',
            `${videoBitrate}k`,
            '-payload_type',
            '99',
            '-ssrc',
            String(sessionInfo.video_ssrc),
            '-f',
            'rtp',
            '-srtp_out_suite',
            'AES_CM_128_HMAC_SHA1_80',
            '-srtp_out_params',
            sessionInfo.video_srtp.toString('base64'),
            `srtp://${sessionInfo.address}:${sessionInfo.video_port}?rtcpport=${sessionInfo.video_port}&localrtcpport=${sessionInfo.video_port}&pkt_size=${mtu}`
        ];
    }

    async _connectRoomWithTimeout(room, token, timeoutMs = LIVEKIT_CONNECT_TIMEOUT_MS) {
        let timer;
        let timedOut = false;
        const connectPromise = room.connect(LIVEKIT_URL, token, { autoSubscribe: true }).then(
            () => {
                if (timedOut) {
                    room.disconnect().catch(() => {});
                }
            },
            (err) => {
                if (!timedOut) throw err;
            }
        );
        try {
            await Promise.race([
                connectPromise,
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        timedOut = true;
                        reject(new Error(`LiveKit room connect timed out after ${timeoutMs}ms`));
                    }, timeoutMs);
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async _startLiveKitStream(sessionIdentifier, request) {
        const shortId = sessionIdentifier.substring(0, 8);
        const sessionInfo = this.pendingSessions[sessionIdentifier];

        if (!sessionInfo) {
            this.log.error(`[LiveKitDelegate] No pending session found for ${shortId}`);
            return;
        }

        delete this.pendingSessions[sessionIdentifier];

        const startTime = Date.now();

        // Get LiveKit token
        let token;
        try {
            token = await this._getLiveKitToken();
        } catch (e) {
            this.log.error(`[LiveKitDelegate] Failed to get LiveKit token: ${e.message}`);
            throw e;
        }

        // Stream parameters
        const width = request.video.width ?? 1920;
        const height = request.video.height ?? 1080;
        let fps = this.cameraDetails.cameraSettings?.admin?.fps || 30;
        let videoBitrate = this.cameraDetails.cameraSettings?.admin?.bitRate || 2000;
        const mtu = request.video.mtu ?? 1316;

        if (request.video.fps < fps) fps = request.video.fps;
        if (request.video.max_bit_rate < videoBitrate) videoBitrate = request.video.max_bit_rate;

        if (this.ss3Camera.debug) {
            this.log(`[LiveKitDelegate] Stream: ${width}x${height}@${fps}fps bitrate=${videoBitrate}kbps mtu=${mtu}`);
        }

        // Hardware encoder when the probe confirmed one, software otherwise
        const encoder = await resolveEncoder(this.ss3Camera.ffmpegPath, this.cameraOptions, this.log);

        const room = new Room();
        let frameCount = 0;
        let droppedFrames = 0;
        let byteCount = 0;
        let videoTrackAttached = false;

        const session = {
            room,
            ffmpeg: null,
            videoStream: null,
            startTime,
            stopping: false,
            lastFrame: null,
            lastFrameTime: 0,
            targetWidth: width,
            targetHeight: height,
            statsInterval: null,
            frameCount: () => frameCount,
            droppedFrames: () => droppedFrames,
            byteCount: () => byteCount
        };

        const spawnStreamFfmpeg = (srcWidth, srcHeight) => {
            const ffmpegArgs = this._buildStreamFfmpegArgs({
                srcWidth,
                srcHeight,
                width,
                height,
                fps,
                videoBitrate,
                mtu,
                encoder,
                sessionInfo
            });

            const ffmpeg = spawn(this.ss3Camera.ffmpegPath, ffmpegArgs, { env: process.env });
            session.ffmpeg = ffmpeg;
            session.ffmpegWidth = srcWidth;
            session.ffmpegHeight = srcHeight;

            ffmpeg.stdin.on('error', () => {}); // Guard against EPIPE on shutdown/crash

            const handleFfmpegExit = (reason) => {
                if (this.ss3Camera.debug) {
                    this.log(
                        `[LiveKitDelegate] FFmpeg stopped (${reason}, frames: ${frameCount}, dropped: ${droppedFrames})`
                    );
                }
                if (!session.stopping && this.ongoingSessions[sessionIdentifier] === session) {
                    this._stopLiveKitStream(sessionIdentifier).catch(() => {});
                    this.controller.forceStopStreamingSession?.(sessionIdentifier);
                }
            };

            ffmpeg.stderr.on('data', (data) => {
                const msg = data.toString().trim();
                if (this.ss3Camera.debug && (msg.includes('error') || msg.includes('Error') || frameCount < 3)) {
                    this.log(`[LiveKitDelegate] FFmpeg: ${msg}`);
                }
            });

            ffmpeg.on('error', (err) => handleFfmpegExit(`error: ${err.message}`));
            ffmpeg.on('close', (code) => handleFfmpegExit(`code: ${code}`));

            return ffmpeg;
        };

        const attachVideoTrack = async (track, participantIdentity) => {
            if (videoTrackAttached || session.stopping) return;
            videoTrackAttached = true;

            if (this.ss3Camera.debug) {
                this.log(`[LiveKitDelegate] Video track subscribed from ${participantIdentity}`);
            }

            const videoStream = new VideoStream(track);
            session.videoStream = videoStream;

            // Process frames
            try {
                for await (const event of videoStream) {
                    if (session.stopping) break;
                    const frame = event.frame;

                    // Skip tiny negotiation placeholder frames (e.g. 2x2) that would
                    // corrupt rawvideo byte alignment in FFmpeg.
                    if (frame.width < 100 || frame.height < 100) {
                        continue;
                    }

                    // Defer FFmpeg spawn until the first real frame tells us true WxH
                    if (!session.ffmpeg) {
                        spawnStreamFfmpeg(frame.width, frame.height);
                    }

                    // Guard rawvideo pipe alignment if WebRTC adapts resolution mid-stream
                    if (frame.width !== session.ffmpegWidth || frame.height !== session.ffmpegHeight) {
                        droppedFrames++;
                        continue;
                    }

                    session.lastFrame = frame;
                    session.lastFrameTime = Date.now();

                    // Drop incoming frames while FFmpeg's stdin pipe is full instead of
                    // buffering 3.11 MB/frame unboundedly in Node heap.
                    if (!session.ffmpeg.stdin.writable || session.ffmpeg.stdin.writableNeedDrain) {
                        droppedFrames++;
                        continue;
                    }

                    const frameBuffer = this._frameToI420Buffer(frame);
                    if (frameBuffer) {
                        session.ffmpeg.stdin.write(frameBuffer);
                        frameCount++;
                        byteCount += frameBuffer.length;

                        if (frameCount === 1 && this.ss3Camera.debug) {
                            this.log(
                                `[LiveKitDelegate] First frame written (${frame.width}x${frame.height}, type=${frame.type}, ${frameBuffer.length} bytes)`
                            );
                        }
                    }
                }
            } catch (e) {
                if (this.ss3Camera.debug) {
                    this.log(`[LiveKitDelegate] VideoStream ended: ${e.message}`);
                }
            }
        };

        // Register listeners BEFORE room.connect() so tracks subscribed during
        // connect() are never missed (prevents silent 0-frame streams).
        room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
            if (track.kind !== TrackKind.KIND_VIDEO) return;
            attachVideoTrack(track, participant?.identity || 'unknown');
        });

        room.on(RoomEvent.Disconnected, () => {
            if (!session.stopping && this.ongoingSessions[sessionIdentifier] === session) {
                this.log(`[LiveKitDelegate] LiveKit room disconnected for session ${shortId}`);
                this._stopLiveKitStream(sessionIdentifier).catch(() => {});
                this.controller.forceStopStreamingSession?.(sessionIdentifier);
            }
        });

        // Store session before connecting so stop requests arriving mid-connect can clean up
        this.ongoingSessions[sessionIdentifier] = session;

        try {
            if (this.ss3Camera.debug) {
                this.log('[LiveKitDelegate] Connecting to LiveKit room...');
            }

            await this._connectRoomWithTimeout(room, token);

            if (session.stopping || this.ongoingSessions[sessionIdentifier] !== session) {
                return;
            }

            if (this.ss3Camera.debug) {
                this.log(`[LiveKitDelegate] Connected to room: ${room.name}`);
            }

            // Catch any video track already subscribed before connect() resolved
            if (!videoTrackAttached && room.remoteParticipants) {
                for (const participant of room.remoteParticipants.values()) {
                    const publications = participant.trackPublications?.values?.() || [];
                    for (const pub of publications) {
                        if (pub.track && pub.track.kind === TrackKind.KIND_VIDEO) {
                            attachVideoTrack(pub.track, participant.identity || 'unknown');
                            break;
                        }
                    }
                    if (videoTrackAttached) break;
                }
            }

            // Stats logging
            session.statsInterval = setInterval(() => {
                if (this.ss3Camera.debug) {
                    this.log(
                        `[LiveKitDelegate] Stream stats: ${frameCount} frames (${droppedFrames} dropped), ${Math.round(byteCount / 1024)}KB total`
                    );
                }
            }, 10000);

            this.log(`[LiveKitDelegate] Stream started for session ${shortId}`);
        } catch (e) {
            this.log.error(`[LiveKitDelegate] Failed to start stream: ${e.message}`);
            await this._stopLiveKitStream(sessionIdentifier);
            throw e;
        }
    }

    _frameToI420Buffer(frame) {
        // LiveKit VideoFrame provides I420 (YUV420P) data
        // Just pass it directly to FFmpeg
        try {
            const data = frame.data;
            if (data instanceof Buffer) {
                return data;
            } else if (data.buffer) {
                return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            } else {
                return Buffer.from(data);
            }
        } catch (_e) {
            return null;
        }
    }

    async _stopLiveKitStream(sessionIdentifier) {
        const shortId = sessionIdentifier.substring(0, 8);
        const session = this.ongoingSessions[sessionIdentifier];

        if (!session) {
            if (this.ss3Camera.debug) {
                this.log(`[LiveKitDelegate] No active session found for ${shortId}`);
            }
            return;
        }

        if (session.stopping) return;
        session.stopping = true;
        delete this.ongoingSessions[sessionIdentifier];

        const duration = session.startTime ? Math.round((Date.now() - session.startTime) / 1000) : 0;
        this.log(`[LiveKitDelegate] Stopping session ${shortId} (duration: ${duration}s)`);

        // Refresh snapshot cache from the last live frame so Home tiles stay fresh,
        // without overwriting a newer snapshot that landed while encoding.
        if (
            session.lastFrame &&
            (!this.cachedSnapshot || Date.now() - this.snapshotCacheTime > 30000)
        ) {
            const genAtStop = this.snapshotGeneration;
            const cacheTimeAtStop = this.snapshotCacheTime;
            this._frameToJpeg(session.lastFrame, session.targetWidth || 1280, session.targetHeight || 720)
                .then((jpeg) => {
                    if (this.snapshotGeneration === genAtStop && this.snapshotCacheTime === cacheTimeAtStop) {
                        this.cachedSnapshot = jpeg;
                        this.snapshotCacheTime = Date.now();
                    }
                })
                .catch(() => {});
        }

        // Clear stats interval
        if (session.statsInterval) {
            clearInterval(session.statsInterval);
            session.statsInterval = null;
        }

        // Close video stream iterator
        if (session.videoStream?.close) {
            try {
                session.videoStream.close();
            } catch (_e) {
                // Ignore errors during cleanup
            }
        }

        // Stop FFmpeg (with bounded SIGKILL fallback cleared on exit)
        if (session.ffmpeg) {
            const ff = session.ffmpeg;
            try {
                if (this.ss3Camera.debug) {
                    this.log('[LiveKitDelegate] Terminating FFmpeg process');
                }
                const killTimer = setTimeout(() => {
                    try {
                        ff.kill('SIGKILL');
                    } catch (_e) {
                        // Already dead
                    }
                }, FFMPEG_SIGKILL_DELAY_MS);
                ff.once('close', () => clearTimeout(killTimer));
                ff.stdin.end();
                ff.kill('SIGTERM');
            } catch (_e) {
                // Ignore errors during cleanup
            }
        }

        // Disconnect from LiveKit
        if (session.room) {
            try {
                await session.room.disconnect();
            } catch (_e) {
                // Ignore errors during cleanup
            }
        }

        this.log(`[LiveKitDelegate] Session ${shortId} stopped`);
    }

    /**
     * Calculate snapshot cache TTL based on camera power source
     * Battery cameras not plugged in get extended cache to preserve battery
     */
    _calculateSnapshotCacheTTL() {
        const DEFAULT_TTL = 60000; // 1 minute for wired cameras
        const BATTERY_TTL = 300000; // 5 minutes for battery cameras

        const isBatteryCamera = this.cameraDetails.supportedFeatures?.battery === true;
        const isPluggedIn = this.cameraDetails.currentState?.batteryCharging === true;

        if (isBatteryCamera && !isPluggedIn) {
            if (this.ss3Camera.debug) {
                this.log(
                    '[LiveKitDelegate] Battery camera detected (not charging) - using extended snapshot cache (5 min)'
                );
            }
            return BATTERY_TTL;
        }

        return DEFAULT_TTL;
    }

    /**
     * Check if this camera supports battery power
     */
    isBatteryCamera() {
        return this.cameraDetails.supportedFeatures?.battery === true;
    }

    /**
     * Get current battery level (0-100) or null if not a battery camera
     */
    getBatteryLevel() {
        if (!this.isBatteryCamera()) return null;
        return this.cameraDetails.cameraStatus?.batteryPercentage ?? null;
    }

    /**
     * Check if camera is currently charging/plugged in
     */
    isCharging() {
        return this.cameraDetails.currentState?.batteryCharging === true;
    }
}

export default LiveKitStreamingDelegate;
