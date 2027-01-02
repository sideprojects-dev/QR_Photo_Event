import { state } from './state.js?v=8'

const DEFAULT_RETRY_MS = 2000
let retryAt = 0
let timer

export function pauseUploads(retryAfter) {
    const now = Date.now()
    const value = retryAfter?.trim() || ''
    let deadline
    if (/^[0-9]+$/.test(value)) {
        deadline = now + Number(value) * 1000
    } else {
        const time = Date.parse(value)
        if (Number.isFinite(time) && new Date(time).toUTCString() === value) deadline = time
    }
    if (!Number.isSafeInteger(deadline) || deadline > 8.64e15) deadline = now + DEFAULT_RETRY_MS
    retryAt = Math.max(retryAt, deadline)
}

export function uploadWaitMs() {
    const remaining = retryAt - Date.now()
    if (remaining > 0) return remaining
    retryAt = 0
    return 0
}

export function updateSendButton() {
    clearTimeout(timer)
    timer = undefined
    const button = document.getElementById('btnSend')
    if (!button) return

    const pending = state.selectedPhotos.some(photo => photo.file)
    const uploading = document.body.classList.contains('uploading')
    const wait = pending || state.capturedFile ? uploadWaitMs() : 0
    button.disabled = uploading || wait > 0 || (state.selectedPhotos.length > 0 && !pending)
    if (wait > 0) {
        button.textContent = `Reîncearcă în ${Math.ceil(wait / 1000)} s`
        if (!uploading) timer = setTimeout(updateSendButton, wait % 1000 || 1000)
    } else {
        button.textContent = state.selectedPhotos.some(photo => ['error', 'uncertain'].includes(photo.status))
            ? 'Reîncearcă' : 'Trimite'
    }
}
