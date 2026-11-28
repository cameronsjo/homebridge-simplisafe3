/*global Buffer, process */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import ip from 'ip';
import isDocker from 'is-docker';
import jpegExtract from 'jpeg-extract';

const dnsLookup = promisify(dns.lookup);
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const SNAPSHOT_CACHE_TTL_MS = 10 * 1000;
const SNAPSHOT_TIMEOUT_MS = 10 * 1000;

const privacyShutterImage = path.resolve(__dirname, '..', 'images', 'privacyshutter_snapshot.png');
const privacyShutterImageInBytes = fs.readFileSync(privacyShutterImage);
const unsupportedCameraImage = path.resolve(__dirname, '..', 'images', 'unsupportedcamera_snapshot.png');
const unsupportedCameraImageInBytes = fs.readFileSync(unsupportedCameraImage);

class StreamingDelegate {
    constructor(ss3Camera) {
        this.ss3Camera = ss3Camera;
        this.simplisafe = ss3Camera.simplisafe;
        this.log = ss3Camera.log;
        this.api = ss3Camera.api;
        this.cameraOptions = ss3Camera.cameraOptions;
        this.cameraDetails = ss3Camera.cameraDetails;

        this.pendingSessions = {};
        this.ongoingSessions = {};
        this.cachedSnapshots = new Map();
        this.snapshotCacheTTL = SNAPSHOT_CACHE_TTL_MS;
        this.snapshotGeneration = 0;
        this.inFlightSnapshots = new Map();
        this.serverIpAddress = null;
        this.serverIpCacheTime = 0;

        const fps = this.cameraDetails.cameraSettings.admin.fps;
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
                        type: this.api.hap.AudioStreamingCodecType.AAC_ELD,
                        samplerate: this.api.hap.AudioStreamingSamplerate.KHZ_16
                    }
                ]
            }
        };

        const resolution = this.cameraDetails.cameraSettings.pictureQuality;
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
    }

    invalidateSnapshotCache() {
        this.snapshotGeneration += 1;
        this.inFlightSnapshots.clear();
        for (const entry of this.cachedSnapshots.values()) {
            entry.time = 0;
        }
    }

    updateCameraDetails(cameraDetails) {
        if (cameraDetails) {
            this.cameraDetails = cameraDetails;
        }
    }

    async _resolveMediaHost() {
        if (this.serverIpAddress && Date.now() - this.serverIpCacheTime < DNS_CACHE_TTL_MS) {
            return this.serverIpAddress;
        }
        try {
            const newIpAddress = await dnsLookup('media.simplisafe.com');
            this.serverIpAddress = newIpAddress.address;
            this.serverIpCacheTime = Date.now();
            return this.serverIpAddress;
        } catch (err) {
            if (this.serverIpAddress) {
                return this.serverIpAddress;
            }
            throw err;
        }
    }

    async _fetchSnapshotWithTimeout(url) {
        let timer;
        try {
            return await Promise.race([
                jpegExtract(url),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`Snapshot request timed out after ${SNAPSHOT_TIMEOUT_MS}ms`));
                    }, SNAPSHOT_TIMEOUT_MS);
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async handleSnapshotRequest(request, callback) {
        if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
            callback(new Error('Camera snapshot request blocked (rate limited)'));
            return;
        }

        const resolution = `${request.width}x${request.height}`;
        if (this.ss3Camera.debug)
            this.log(`Handling camera snapshot for '${this.cameraDetails.cameraSettings.cameraName}' at ${resolution}`);

        if (this.ss3Camera.isUnsupported()) {
            this.handleUnsupportedCameraSnapshotRequest(callback);
            return;
        }

        if (!this.ss3Camera.motionIsTriggered && this.ss3Camera.supportsPrivacyShutter()) {
            // Because if privacy shutter is closed we dont want snapshots triggering it to open
            const alarmSystem = await this.simplisafe.getAlarmSystem();
            switch (alarmSystem.alarmState) {
                case 'OFF':
                    if (this.cameraDetails.cameraSettings.shutterOff !== 'open') {
                        this.handlePrivacyShutterClosedSnapshotRequest(callback);
                        return;
                    }
                    break;

                case 'HOME':
                    if (this.cameraDetails.cameraSettings.shutterHome !== 'open') {
                        this.handlePrivacyShutterClosedSnapshotRequest(callback);
                        return;
                    }
                    break;

                case 'AWAY':
                    if (this.cameraDetails.cameraSettings.shutterAway !== 'open') {
                        this.handlePrivacyShutterClosedSnapshotRequest(callback);
                        return;
                    }
                    break;
            }
        }

        const cached = this.cachedSnapshots.get(resolution);
        if (cached && Date.now() - cached.time < this.snapshotCacheTTL) {
            callback(undefined, cached.img);
            return;
        }

        const gen = this.snapshotGeneration;
        const inFlightKey = `${gen}:${resolution}`;
        let pending = this.inFlightSnapshots.get(inFlightKey);
        if (!pending) {
            pending = (async () => {
                try {
                    await this._resolveMediaHost();
                } catch (_err) {
                    this.log.error('Could not resolve hostname for media.simplisafe.com');
                }

                const url = {
                    url: `https://${this.serverIpAddress}/v1/${this.ss3Camera.cameraDetails.uuid}/mjpg?x=${request.width}&fr=1`,
                    headers: {
                        Authorization: `Bearer ${this.ss3Camera.authManager.accessToken}`
                    },
                    rejectUnauthorized: false // OK because we are using IP and just polled DNS
                };

                const img = await this._fetchSnapshotWithTimeout(url);
                if (this.snapshotGeneration === gen) {
                    this.cachedSnapshots.set(resolution, { img, time: Date.now() });
                }
                return img;
            })().finally(() => {
                if (this.inFlightSnapshots.get(inFlightKey) === pending) {
                    this.inFlightSnapshots.delete(inFlightKey);
                }
            });
            this.inFlightSnapshots.set(inFlightKey, pending);
        }

        try {
            const img = await pending;
            if (this.ss3Camera.debug)
                this.log(
                    `Closed '${this.cameraDetails.cameraSettings.cameraName}' snapshot request with ${Math.round(img.length / 1000)}kB image`
                );
            callback(undefined, img);
        } catch (err) {
            const stale = this.cachedSnapshots.get(resolution);
            if (stale) {
                this.log.warn(
                    `Snapshot request failed for '${this.cameraDetails.cameraSettings.cameraName}', serving stale snapshot:`,
                    err.message || err
                );
                callback(undefined, stale.img);
                return;
            }
            this.log.error(
                'An error occurred while making snapshot request:',
                err.statusCode ? err.statusCode : '',
                err.statusMessage ? err.statusMessage : ''
            );
            if (this.ss3Camera.debug) this.log.error(err);
            callback(err);
        }
    }

    handlePrivacyShutterClosedSnapshotRequest(callback) {
        if (this.ss3Camera.debug)
            this.log(
                `Camera snapshot request ignored, '${this.cameraDetails.cameraSettings.cameraName}' privacy shutter closed`
            );
        callback(undefined, privacyShutterImageInBytes);
    }

    handleUnsupportedCameraSnapshotRequest(callback) {
        if (this.ss3Camera.debug)
            this.log(
                `Camera snapshot request ignored, '${this.cameraDetails.cameraSettings.cameraName}' is not supported`
            );
        callback(undefined, unsupportedCameraImageInBytes);
    }

    prepareStream(request, callback) {
        if (this.ss3Camera.debug) this.log('Prepare stream with request:', request);
        const response = {};
        const sessionInfo = {
            address: request.targetAddress
        };

        const sessionID = request.sessionID;

        if (request.video) {
            const ssrcSource = crypto.randomBytes(4);
            ssrcSource[0] = 0;
            const ssrc = ssrcSource.readInt32BE(0, true);

            response.video = {
                port: request.video.port,
                ssrc: ssrc,
                srtp_key: request.video.srtp_key,
                srtp_salt: request.video.srtp_salt
            };

            sessionInfo.video_port = request.video.port;
            sessionInfo.video_srtp = Buffer.concat([request.video.srtp_key, request.video.srtp_salt]);
            sessionInfo.video_ssrc = ssrc;
        }

        if (request.audio) {
            const ssrcSource = crypto.randomBytes(4);
            ssrcSource[0] = 0;
            const ssrc = ssrcSource.readInt32BE(0, true);

            response.audio = {
                port: request.audio.port,
                ssrc: ssrc,
                srtp_key: request.audio.srtp_key,
                srtp_salt: request.audio.srtp_salt
            };

            sessionInfo.audio_port = request.audio.port;
            sessionInfo.audio_srtp = Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]);
            sessionInfo.audio_ssrc = ssrc;
        }

        const myIPAddress = ip.address();
        response.address = {
            address: myIPAddress,
            type: ip.isV4Format(myIPAddress) ? 'v4' : 'v6'
        };

        this.pendingSessions[this.api.hap.uuid.unparse(sessionID)] = sessionInfo;

        callback(undefined, response);
    }

    async handleStreamRequest(request, callback) {
        if (this.ss3Camera.debug) this.log('handleStreamRequest with request:', request);

        if (this.ss3Camera.isUnsupported()) {
            const err = new Error(`Camera ${this.ss3Camera.name} is unsupported`);
            this.log.error(err);
            callback(err);
            return;
        }

        const sessionId = request.sessionID;
        if (sessionId) {
            const sessionIdentifier = this.api.hap.uuid.unparse(sessionId);

            if (request.type === 'start') {
                if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
                    delete this.pendingSessions[sessionIdentifier];
                    const err = new Error('Camera stream request blocked (rate limited)');
                    this.log.error(err);
                    callback(err);
                    return;
                }

                const sessionInfo = this.pendingSessions[sessionIdentifier];
                if (sessionInfo) {
                    let width = request.video.width ?? 1920;
                    let fps = this.cameraDetails.cameraSettings.admin.fps;
                    let videoBitrate = this.cameraDetails.cameraSettings.admin.bitRate;
                    const audioBitrate = request.audio.max_bit_rate ?? 96;
                    const audioSamplerate = request.audio.sample_rate ?? 16;
                    const mtu = request.video.mtu ?? 1316;

                    if (request.video.fps < fps) {
                        fps = request.video.fps;
                    }
                    if (request.video.max_bit_rate < videoBitrate) {
                        videoBitrate = request.video.max_bit_rate;
                    }

                    try {
                        await this._resolveMediaHost();
                    } catch (err) {
                        delete this.pendingSessions[sessionIdentifier];
                        this.log.error(
                            'Camera stream request failed, could not resolve hostname for media.simplisafe.com',
                            err
                        );
                        callback(err);
                        return;
                    }

                    let sourceArgs = [
                        ['-headers', `Authorization: Bearer ${this.ss3Camera.authManager.accessToken}`],
                        [
                            '-i',
                            `https://${this.serverIpAddress}/v1/${this.ss3Camera.cameraDetails.uuid}/flv?x=${width}&audioEncoding=AAC`
                        ]
                    ];

                    let videoArgs = [
                        ['-map', '0:0'],
                        ['-vcodec', 'libx264'],
                        ['-tune', 'zerolatency'],
                        ['-preset', 'ultrafast'],
                        ['-threads', '2'],
                        ['-pix_fmt', 'yuv420p'],
                        ['-r', fps],
                        ['-vf', `scale=${width}:-2`],
                        ['-b:v', `${videoBitrate}k`],
                        ['-bufsize', `${2 * videoBitrate}k`],
                        ['-maxrate', `${videoBitrate}k`],
                        ['-payload_type', 99],
                        ['-ssrc', sessionInfo.video_ssrc],
                        ['-f', 'rtp'],
                        ['-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80'],
                        ['-srtp_out_params', sessionInfo.video_srtp.toString('base64')],
                        [
                            `srtp://${sessionInfo.address}:${sessionInfo.video_port}?rtcpport=${sessionInfo.video_port}&localrtcpport=${sessionInfo.video_port}&pkt_size=${mtu}`
                        ]
                    ];

                    let audioArgs = [
                        ['-map', '0:1'],
                        ['-acodec', 'libfdk_aac'],
                        ['-flags', '+global_header'],
                        ['-profile:a', 'aac_eld'],
                        ['-ac', '1'],
                        ['-ar', `${audioSamplerate}k`],
                        ['-b:a', `${audioBitrate}k`],
                        ['-bufsize', `${2 * audioBitrate}k`],
                        ['-payload_type', 110],
                        ['-ssrc', sessionInfo.audio_ssrc],
                        ['-f', 'rtp'],
                        ['-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80'],
                        ['-srtp_out_params', sessionInfo.audio_srtp.toString('base64')],
                        [
                            `srtp://${sessionInfo.address}:${sessionInfo.audio_port}?rtcpport=${sessionInfo.audio_port}&localrtcpport=${sessionInfo.audio_port}&pkt_size=188`
                        ]
                    ];

                    if (isDocker() && (!this.ss3Camera.cameraOptions || !this.ss3Camera.cameraOptions.ffmpegPath)) {
                        // if docker and no custom binary specified
                        if (this.ss3Camera.debug)
                            this.log(
                                'Detected running in docker container with bundled binary, limiting to 720px wide'
                            );
                        width = Math.min(width, 720);
                        const vFilterArg = videoArgs.find((arg) => arg[0] === '-vf');
                        vFilterArg[1] = `scale=${width}:-2`;
                    }

                    if (request.audio && request.audio.codec === 'OPUS') {
                        // Request is for OPUS codec, serve that
                        const iArg = sourceArgs.find((arg) => arg[0] === '-i');
                        iArg[1] = iArg[1].replace('&audioEncoding=AAC', '');
                        const aCodecArg = audioArgs.find((arg) => arg[0] === '-acodec');
                        aCodecArg[1] = 'libopus';
                        const profileArg = audioArgs.find((arg) => arg[0] === '-profile:a');
                        audioArgs.splice(audioArgs.indexOf(profileArg), 1);
                    }

                    if (this.ss3Camera.cameraOptions) {
                        if (this.ss3Camera.cameraOptions.enableHwaccelRpi) {
                            const iArg = sourceArgs.find((arg) => arg[0] === '-i');
                            sourceArgs.splice(sourceArgs.indexOf(iArg), 0, ['-vcodec', 'h264_mmal']);
                            const vCodecArg = videoArgs.find((arg) => arg[0] === '-vcodec');
                            vCodecArg[1] = 'h264_omx';
                            videoArgs = videoArgs.filter((arg) => arg[0] !== '-tune');
                            videoArgs = videoArgs.filter((arg) => arg[0] !== '-preset');
                        }

                        if (this.ss3Camera.cameraOptions.sourceOptions) {
                            const options =
                                typeof this.ss3Camera.cameraOptions.sourceOptions === 'string'
                                    ? Object.fromEntries(
                                          this.ss3Camera.cameraOptions.sourceOptions
                                              .split('-')
                                              .filter((x) => x)
                                              .map((arg) => `-${arg}`)
                                              .map((a) => a.split(' ').filter((x) => x))
                                      )
                                    : this.ss3Camera.cameraOptions.sourceOptions; // support old config schema
                            for (const key in options) {
                                const value = options[key];
                                const existingArg = sourceArgs.find((arg) => arg[0] === key);
                                if (existingArg) {
                                    if (value === false) {
                                        sourceArgs = sourceArgs.filter((arg) => arg[0] !== key);
                                    } else {
                                        existingArg[1] = options[key];
                                    }
                                } else {
                                    sourceArgs.unshift([key, options[key]]);
                                }
                            }
                        }

                        if (this.ss3Camera.cameraOptions.videoOptions) {
                            const options =
                                typeof this.ss3Camera.cameraOptions.videoOptions === 'string'
                                    ? Object.fromEntries(
                                          this.ss3Camera.cameraOptions.videoOptions
                                              .split('-')
                                              .filter((x) => x)
                                              .map((arg) => `-${arg}`)
                                              .map((a) => a.split(' ').filter((x) => x))
                                      )
                                    : this.ss3Camera.cameraOptions.videoOptions; // support old config schema
                            for (const key in options) {
                                const value = options[key];
                                const existingArg = videoArgs.find((arg) => arg[0] === key);
                                if (existingArg) {
                                    if (value === false) {
                                        videoArgs = videoArgs.filter((arg) => arg[0] !== key);
                                    } else {
                                        existingArg[1] = options[key];
                                    }
                                } else {
                                    videoArgs.push([key, options[key]]);
                                }
                            }
                        }

                        if (this.ss3Camera.cameraOptions.audioOptions) {
                            const options =
                                typeof this.ss3Camera.cameraOptions.audioOptions === 'string'
                                    ? Object.fromEntries(
                                          this.ss3Camera.cameraOptions.audioOptions
                                              .split('-')
                                              .filter((x) => x)
                                              .map((arg) => `-${arg}`)
                                              .map((a) => a.split(' ').filter((x) => x))
                                      )
                                    : this.ss3Camera.cameraOptions.audioOptions; // support old config schema
                            for (const key in options) {
                                const value = options[key];
                                const existingArg = audioArgs.find((arg) => arg[0] === key);
                                if (existingArg) {
                                    if (value === false) {
                                        audioArgs = audioArgs.filter((arg) => arg[0] !== key);
                                    } else {
                                        existingArg[1] = options[key];
                                    }
                                } else {
                                    audioArgs.push([key, options[key]]);
                                }
                            }
                        }
                    }

                    const source = [].concat(
                        ...sourceArgs.map((arg) => arg.map((a) => (typeof a === 'string' ? a.trim() : a)))
                    );
                    const video = [].concat(
                        ...videoArgs.map((arg) => arg.map((a) => (typeof a === 'string' ? a.trim() : a)))
                    );
                    const audio = [].concat(
                        ...audioArgs.map((arg) => arg.map((a) => (typeof a === 'string' ? a.trim() : a)))
                    );

                    try {
                        const cmd = spawn(this.ss3Camera.ffmpegPath, [...source, ...video, ...audio], {
                            env: process.env
                        });

                        if (this.ss3Camera.debug) {
                            this.log(`Start streaming video for camera '${this.ss3Camera.name}'`);
                            this.log(
                                [this.ss3Camera.ffmpegPath, source.join(' '), video.join(' '), audio.join(' ')].join(
                                    ' '
                                )
                            );
                        }

                        let started = false;
                        cmd.stderr.on('data', (data) => {
                            if (!started) {
                                started = true;
                                if (this.ss3Camera.debug) this.log('FFMPEG received first frame');
                                callback(); // do not forget to execute callback once set up
                            }
                            if (this.ss3Camera.debug) {
                                this.log(data.toString());
                            }
                        });

                        cmd.on('error', (err) => {
                            this.log.error('An error occurred while making stream request:', err);
                            callback(err);
                        });

                        cmd.on('close', (code) => {
                            switch (code) {
                                case null:
                                case 0:
                                case 255:
                                    if (this.ss3Camera.debug) this.log('Camera stopped streaming');
                                    break;
                                default:
                                    if (this.ss3Camera.debug) this.log(`Error: FFmpeg exited with code ${code}`);
                                    if (!started) {
                                        callback(new Error(`Error: FFmpeg exited with code ${code}`));
                                    } else {
                                        this.controller.forceStopStreamingSession(sessionId);
                                    }
                                    break;
                            }
                        });

                        this.ongoingSessions[sessionIdentifier] = cmd;
                    } catch (e) {
                        this.log.error(`Unable to spawn ffmpeg process at ${this.ss3Camera.ffmpegPath} with error:`, e);
                        callback(e);
                    }
                }

                delete this.pendingSessions[sessionIdentifier];
            } else if (request.type === 'stop') {
                const cmd = this.ongoingSessions[sessionIdentifier];
                try {
                    if (cmd) {
                        cmd.kill('SIGKILL');
                    }
                } catch (e) {
                    this.log.error('Error occurred terminating the video process!');
                    if (this.ss3Camera.debug) this.log.error(e);
                }

                delete this.ongoingSessions[sessionIdentifier];
                callback();
            }
        }
    }
}

export default StreamingDelegate;
