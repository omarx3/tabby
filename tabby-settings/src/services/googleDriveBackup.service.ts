import * as http from 'http'
import * as crypto from 'crypto'
import { Injectable } from '@angular/core'
import { ConfigService, HostAppService, Platform, PlatformService } from 'tabby-core'

const SCOPE = 'https://www.googleapis.com/auth/drive.file'
const FILE_NAME = 'tabby-connections-backup.json'

/** Backs up profile groups and connections to the user's Google Drive */
@Injectable({ providedIn: 'root' })
export class GoogleDriveBackupService {
    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private hostApp: HostAppService,
    ) { }

    isAvailable (): boolean {
        // needs a loopback HTTP server for the OAuth redirect
        return this.hostApp.platform !== Platform.Web
    }

    isConnected (): boolean {
        return !!this.config.store.googleDriveBackup.refreshToken
    }

    /** OAuth "installed app" flow: loopback redirect + PKCE */
    async connect (): Promise<void> {
        const { clientId } = this.config.store.googleDriveBackup
        if (!clientId || !this.config.store.googleDriveBackup.clientSecret) {
            throw new Error('Client ID and client secret are required')
        }
        const verifier = crypto.randomBytes(32).toString('base64url')
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
        const state = crypto.randomBytes(16).toString('hex')

        const server = http.createServer()
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const redirectUri = `http://127.0.0.1:${(server.address() as any).port}`
        try {
            const code = await new Promise<string>((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('Google sign-in timed out')), 5 * 60 * 1000)
                server.on('request', (req, res) => {
                    const params = new URL(req.url ?? '/', redirectUri).searchParams
                    if (!params.has('code') && !params.has('error')) {
                        res.writeHead(404).end()
                        return
                    }
                    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('You can close this window and return to Tabby.')
                    clearTimeout(timeout)
                    if (params.get('state') !== state) {
                        reject(new Error('OAuth state mismatch'))
                    } else if (params.get('error')) {
                        reject(new Error(`Google sign-in failed: ${params.get('error')}`))
                    } else {
                        resolve(params.get('code')!)
                    }
                })
                const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
                    client_id: clientId,
                    redirect_uri: redirectUri,
                    response_type: 'code',
                    scope: SCOPE,
                    code_challenge: challenge,
                    code_challenge_method: 'S256',
                    access_type: 'offline',
                    prompt: 'consent',
                    state,
                }).toString()
                this.platform.openExternal(authUrl)
            })
            const tokens = await this.tokenRequest({
                grant_type: 'authorization_code',
                code,
                code_verifier: verifier,
                redirect_uri: redirectUri,
            })
            this.config.store.googleDriveBackup.refreshToken = tokens.refresh_token
            await this.config.save()
        } finally {
            server.close()
        }
    }

    async disconnect (): Promise<void> {
        this.config.store.googleDriveBackup.refreshToken = null
        this.config.store.googleDriveBackup.fileId = null
        await this.config.save()
    }

    /** Uploads groups + profiles as JSON; overwrites the previously created backup file if it still exists */
    async backup (): Promise<void> {
        const { access_token: accessToken } = await this.tokenRequest({
            grant_type: 'refresh_token',
            refresh_token: this.config.store.googleDriveBackup.refreshToken,
        })
        const content = JSON.stringify({
            exportedAt: new Date().toISOString(),
            appVersion: this.platform.getAppVersion(),
            groups: this.config.store.groups,
            profiles: this.config.store.profiles,
        }, null, 2)
        const auth = { Authorization: `Bearer ${accessToken}` }

        const fileId = this.config.store.googleDriveBackup.fileId
        if (fileId) {
            const response = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`, {
                method: 'PATCH',
                headers: { ...auth, 'Content-Type': 'application/json' },
                body: content,
            })
            if (response.ok) {
                return
            }
            if (response.status !== 404) {
                throw new Error(`Drive upload failed: ${response.status} ${await response.text()}`)
            }
            // file was deleted on Drive: fall through and create a new one
        }

        const form = new FormData()
        form.append('metadata', new Blob([JSON.stringify({ name: FILE_NAME, mimeType: 'application/json' })], { type: 'application/json' }))
        form.append('file', new Blob([content], { type: 'application/json' }))
        const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
            method: 'POST',
            headers: auth,
            body: form,
        })
        if (!response.ok) {
            throw new Error(`Drive upload failed: ${response.status} ${await response.text()}`)
        }
        this.config.store.googleDriveBackup.fileId = (await response.json()).id
        await this.config.save()
    }

    private async tokenRequest (params: Record<string, string>): Promise<any> {
        const { clientId, clientSecret } = this.config.store.googleDriveBackup
        const response = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
        })
        if (!response.ok) {
            throw new Error(`Google token request failed: ${response.status} ${await response.text()}`)
        }
        return response.json()
    }
}
