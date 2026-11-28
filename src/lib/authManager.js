// © 2021 Michael Shamoon
// SimpliSafe 3 Authentication Manager

const crypto = require('node:crypto');
const axios = require('axios');
const axiosRetry = require('axios-retry');
const fs = require('node:fs');
const path = require('node:path');
const events = require('node:events');

export const AUTH_EVENTS = {
    REFRESH_CREDENTIALS_SUCCESS: 'REFRESH_CREDENTIALS_SUCCESS',
    REFRESH_CREDENTIALS_FAILURE: 'REFRESH_CREDENTIALS_FAILURE'
};

const ssOAuth = axios.create({
    baseURL: 'https://auth.simplisafe.com/oauth'
});
axiosRetry(ssOAuth, { retries: 3 });

const SS_OAUTH_AUTH_URL = 'https://auth.simplisafe.com/authorize';
const SS_OAUTH_CLIENT_ID = '42aBZ5lYrVW12jfOuu3CQROitwxg9sN5';
const SS_OAUTH_AUTH0_CLIENT =
    'eyJ2ZXJzaW9uIjoiMi4zLjIiLCJuYW1lIjoiQXV0aDAuc3dpZnQiLCJlbnYiOnsic3dpZnQiOiI1LngiLCJpT1MiOiIxNi4zIn19';
const SS_OAUTH_REDIRECT_URI = 'com.simplisafe.mobile://auth.simplisafe.com/ios/com.simplisafe.mobile/callback';
const SS_OAUTH_SCOPE = 'offline_access%20email%20openid%20https://api.simplisafe.com/scopes/user:platform';
const SS_OAUTH_AUDIENCE = 'https://api.simplisafe.com/';
const SS_OAUTH_DEVICE = 'iPhone';
const SS_OAUTH_DEVICE_UUID = '0000007E-0000-1000-8000-0026BB765291'; // anything, e.g. hap.Service.SecuritySystem.UUID

const accountsFilename = 'simplisafe3auth.json';

// Refresh this long before the access token expires
const REFRESH_LEAD_MS = 5 * 60 * 1000;
// Bounds for the preemptive refresh timer. A short or missing expires_in would
// otherwise give a zero, negative, or NaN delay, which Node runs every 1ms; a
// delay over 2^31-1 ms overflows to 1ms too.
const MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const MAX_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function refreshIntervalMs(expiresIn) {
    const expiresMs = parseInt(expiresIn, 10) * 1000;
    if (!Number.isFinite(expiresMs)) return MIN_REFRESH_INTERVAL_MS;
    return Math.min(Math.max(expiresMs - REFRESH_LEAD_MS, MIN_REFRESH_INTERVAL_MS), MAX_REFRESH_INTERVAL_MS);
}

// 429 is a rate limit, not a rejected credential, so it must not wipe the tokens
export function isAuthRejection(err) {
    if (!err?.response) return false;
    const status = err.response.status;
    if (status === 429) return false;
    return (status >= 400 && status < 500) || err.response.data === 'Unauthorized';
}

class SimpliSafe3AuthenticationManager extends events.EventEmitter {
    storagePath;
    accessToken;
    refreshToken;
    tokenType = 'Bearer';
    codeVerifier;
    codeChallenge;
    expiry;
    refreshInterval;
    refreshPromise = null;
    chmodWarned = false;
    log;
    debug;

    constructor(storagePath, log, debug) {
        super();
        this.storagePath = storagePath;
        this.log = log || console.log;
        this.debug = debug || false;

        this.parseAccountsFile();

        if (!this.codeVerifier) this.codeVerifier = this.base64URLEncode(crypto.randomBytes(32));
        this.codeChallenge = this.base64URLEncode(this.sha256(this.codeVerifier));
    }

    getSSAuthURL() {
        const loginURL = new URL(SS_OAUTH_AUTH_URL);
        loginURL.searchParams.append('client_id', SS_OAUTH_CLIENT_ID);
        loginURL.searchParams.append('scope', 'SCOPE'); // otherwise this gets URI encoded
        loginURL.searchParams.append('response_type', 'code');
        loginURL.searchParams.append('redirect_uri', SS_OAUTH_REDIRECT_URI);
        loginURL.searchParams.append('code_challenge_method', 'S256');
        loginURL.searchParams.append('code_challenge', this.codeChallenge);
        loginURL.searchParams.append('audience', 'AUDIENCE');
        loginURL.searchParams.append('auth0Client', SS_OAUTH_AUTH0_CLIENT);
        loginURL.searchParams.append('device', SS_OAUTH_DEVICE);
        loginURL.searchParams.append('device_id', SS_OAUTH_DEVICE_UUID);
        return loginURL.toString().replace('SCOPE', SS_OAUTH_SCOPE).replace('AUDIENCE', SS_OAUTH_AUDIENCE);
    }

    _storagePathExists() {
        return fs.existsSync(this.storagePath);
    }

    accountsFileExists() {
        if (!this._storagePathExists()) return false;
        const accountsFile = path.join(this.storagePath, accountsFilename);
        return fs.existsSync(accountsFile);
    }

    parseAccountsFile() {
        if (this.accountsFileExists()) {
            let fileContents;

            try {
                fileContents = fs.readFileSync(path.join(this.storagePath, accountsFilename)).toString();
            } catch {
                fileContents = '{}';
            }

            const account = JSON.parse(fileContents);

            if (account.accessToken !== undefined) {
                this.accessToken = account.accessToken;
                this.refreshToken = account.refreshToken;
                this.codeVerifier = account.codeVerifier;
            }
        } else if (!this._storagePathExists()) {
            throw new Error(`Supplied path ${this.storagePath} does not exist`);
        }
    }

    isAuthenticated() {
        return this.refreshToken !== null && Date.now() < this.expiry;
    }

    parseCodeFromURL(redirectURLStr) {
        let code;
        try {
            const redirectURL = new URL(redirectURLStr);
            const maybeCode = redirectURL.searchParams.get('code');
            if (!maybeCode) {
                throw new Error();
            }
            code = maybeCode;
        } catch (_error) {
            throw new Error('Invalid redirect URL');
        }

        return code;
    }

    base64URLEncode(str) {
        return str.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    }

    sha256(buffer) {
        return crypto.createHash('sha256').update(buffer).digest();
    }

    async getToken(authorizationCode) {
        try {
            const tokenResponse = await ssOAuth.post('/token', {
                grant_type: 'authorization_code',
                client_id: SS_OAUTH_CLIENT_ID,
                code_verifier: this.codeVerifier,
                code: authorizationCode,
                redirect_uri: SS_OAUTH_REDIRECT_URI
            });

            await this._storeToken(tokenResponse.data);
            return this.accessToken;
        } catch (err) {
            throw new Error(`Error getting token: ${err.message ? err.message : err.toString()}`);
        }
    }

    async refreshCredentials() {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }

        this.refreshPromise = this._doRefreshCredentials().finally(() => {
            this.refreshPromise = null;
        });
        return this.refreshPromise;
    }

    async _doRefreshCredentials() {
        if (!this.accountsFileExists() && this.refreshToken === undefined) {
            throw new Error('No valid authentication credentials detected.');
        }

        try {
            if (!this.refreshToken) {
                // E.g. re-trying after failed attempt
                this.parseAccountsFile();
            }
            const refreshTokenResponse = await ssOAuth.post(
                '/token',
                {
                    grant_type: 'refresh_token',
                    client_id: SS_OAUTH_CLIENT_ID,
                    refresh_token: this.refreshToken
                },
                {
                    headers: {
                        // SS seems to need these...
                        Host: 'auth.simplisafe.com',
                        'Content-Type': 'application/json',
                        'Auth0-Client': SS_OAUTH_AUTH0_CLIENT
                    }
                }
            );
            await this._storeToken(refreshTokenResponse.data);
            this.emit(AUTH_EVENTS.REFRESH_CREDENTIALS_SUCCESS);
            if (this.log && this.debug) this.log('SimpliSafe credentials refresh was successful');
        } catch (err) {
            if (this.log && this.debug) this.log('SimpliSafe credentials refresh failed');
            if (isAuthRejection(err)) {
                // this is a true auth failure
                this.refreshToken = this.accessToken = null;
                this.emit(AUTH_EVENTS.REFRESH_CREDENTIALS_FAILURE);
            }
            throw err; // just pass it along
        }
    }

    async _storeToken(token) {
        this.accessToken = token.access_token;
        this.refreshToken = token.refresh_token ?? this.refreshToken;
        this.expiry = Date.now() + parseInt(token.expires_in, 10) * 1000;
        this.tokenType = token.token_type;

        const account = {
            accessToken: this.accessToken,
            codeVerifier: this.codeVerifier,
            refreshToken: this.refreshToken
        };

        const accountsFile = path.join(this.storagePath, accountsFilename);
        // The file holds a live refresh token for an alarm system: owner-only.
        // `mode` applies only when the file is created, so tighten an existing file
        // before the new token goes in. Some mounts (e.g. Docker volumes on Windows
        // hosts) reject chmod; that is logged, not fatal, so refresh keeps working.
        try {
            fs.chmodSync(accountsFile, 0o600);
        } catch (err) {
            // Warn once, debug or not: the user should know the token file stays readable
            if (err.code !== 'ENOENT' && !this.chmodWarned) {
                this.chmodWarned = true;
                const msg = `Unable to restrict ${accountsFilename} to owner-only (0600), it may be readable by other users: ${err.message}`;
                if (this.log.warn) this.log.warn(msg);
                else this.log(msg);
            }
        }
        try {
            fs.writeFileSync(accountsFile, JSON.stringify(account), { mode: 0o600 });
        } catch (err) {
            if (this.log?.error) this.log.error('Unable to write accounts file.', err);
            throw new Error(`Failed storing token with error message "${err.message}"`);
        }

        if (this.refreshInterval) {
            clearInterval(this.refreshInterval);
        }
        this.refreshInterval = setInterval(() => {
            if (this.log && this.debug) this.log('Preemptively authenticating with SimpliSafe');
            this.refreshCredentials().catch((err) => {
                if (this.log?.error) this.log.error(err.toJSON ? err.toJSON() : err);
                if (err.response && (err.response.status === 403 || err.response.data === 'Unauthorized')) {
                    clearInterval(this.refreshInterval); // just disable until next successful one
                }
            });
        }, refreshIntervalMs(token.expires_in));
    }
}

module.exports.SimpliSafe3AuthenticationManager = SimpliSafe3AuthenticationManager;
module.exports.AUTH_EVENTS = AUTH_EVENTS;
module.exports.refreshIntervalMs = refreshIntervalMs;
module.exports.isAuthRejection = isAuthRejection;
export default SimpliSafe3AuthenticationManager;
