import { state } from './state.js?v=8'
import { cameraStartOutcome, restoreCameraPreview, startCamera } from './camera.js?v=19'
import { loadGallery, setGalleryRecovery } from './gallery.js?v=12'
import { clearPreviewObjectUrl } from './preview_urls.js?v=2'
import { withEventAccess } from './guest_access.js?v=1'
import { perfStart, perfRecord } from './perf_monitor.js?v=1'
import { pauseUploads, updateSendButton, uploadWaitMs } from './upload_cooldown.js?v=1'
import {
    clearSelectedPhotos,
    markSelectedPhotoUploaded,
    renderSelectedPhotos,
    updateSelectedPhotoStatus
} from './gallery_upload.js?v=8'

const CHECK_GALLERY = 'Actualizează galeria înainte de a reîncerca. Fișierul poate fi deja salvat.'
const UNCONFIRMED_MESSAGE = `Salvarea nu a putut fi confirmată. ${CHECK_GALLERY}`
const MEDIA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UPLOAD_LIMIT_MESSAGES = {
    upload_bytes_limit: 'Fișierul sau cererea de încărcare este prea mare. Alege un fișier mai mic.',
    image_resolution_limit: 'Rezoluția fotografiei este prea mare pentru formatul ales.',
    jpeg_processing_limit: 'Acest JPEG necesită prea multă memorie pentru procesare. Alege o fotografie cu rezoluție mai mică.'
}

export async function sendFile() {
    const pendingPhotos = state.selectedPhotos.some(
        photo => photo.file && photo.status !== 'success'
    )
    if (
        (!state.capturedFile && !pendingPhotos) ||
        document.body.classList.contains('uploading')
    ) {
        return
    }
    if (uploadWaitMs() > 0) {
        updateSendButton()
        return
    }

    const eventSlug = window.EVENT_SLUG

    const message =
        document.getElementById('message')

    if (!eventSlug) {
        message.hidden = false
        message.textContent =
            'Evenimentul nu a fost identificat. Scanează din nou codul QR.'
        return
    }

    if (pendingPhotos) {
        await sendSelectedPhotos(eventSlug, message)
        return
    }

    const sendButton =
        document.getElementById('btnSend')

    const retakeButton =
        document.getElementById('btnRetake')

    const galleryButton =
        document.getElementById('btnUploadFromGallery')

    message.hidden = true
    message.textContent = ''

    sendButton.disabled = true
    retakeButton.disabled = true
    galleryButton.disabled = true
    document.body.classList.add('uploading')

    showUploadProgress(
        0,
        'Se pregătește upload-ul...'
    )

    const sentFile = state.capturedFile
    const formData = new FormData()

    formData.append(
        'file',
        sentFile
    )

    let cameraRestart
    try {
        const result =
            await uploadWithProgress(
                withEventAccess(`/upload/${
                    encodeURIComponent(eventSlug)
                }`),
                formData,
                percent => {
                    if (percent >= 100) {
                        showUploadProgress(
                            100,
                            'Fișier trimis. Se procesează...'
                        )
                        return
                    }

                    showUploadProgress(
                        percent,
                        'Se încarcă...'
                    )
                }
            )

        if (state.capturedFile !== sentFile) {
            if (result.outcome === 'confirmed') void loadGallery(true)
            return
        }

        if (result.outcome !== 'confirmed') {
            const uncertain = result.outcome === 'uncertain'
            if (uncertain) setGalleryRecovery(sentFile, true)
            message.hidden = false
            message.textContent = result.message
            if (!uncertain && state.unconfirmedUploads.has(sentFile)) {
                message.textContent += ` ${CHECK_GALLERY}`
            }
            showUploadProgress(
                getCurrentProgress(),
                uncertain ? 'Salvare neconfirmată' : 'Încărcare respinsă'
            )
            return
        }

        showUploadProgress(
            100,
            'Gata'
        )

        message.hidden = false
        message.textContent =
            result.data?.mesaj ||
            'Fișier încărcat cu succes.'

        resetCapturedMedia()
        cameraRestart = await startCamera()
        void loadGallery(true)

    } finally {
        document.body.classList.remove(
            'uploading'
        )
        updateSendButton()
        retakeButton.disabled = false
        galleryButton.disabled = false
    }

    // Returning to the foreground can have skipped restoration while the upload was still active.
    if (cameraRestart && cameraStartOutcome(cameraRestart) === 'cancelled') {
        await restoreCameraPreview()
    }
}

async function sendSelectedPhotos(eventSlug, message) {
    const sendButton = document.getElementById('btnSend')
    const retakeButton = document.getElementById('btnRetake')
    const galleryButton = document.getElementById('btnUploadFromGallery')
    const pending = state.selectedPhotos.filter(photo =>
        photo.file && photo.status !== 'success'
    )
    let succeeded = 0
    let rejected = 0
    let uncertain = 0
    let paused = false

    sendButton.disabled = true
    retakeButton.disabled = true
    galleryButton.disabled = true
    document.body.classList.add('uploading')
    renderSelectedPhotos()
    message.hidden = false
    message.textContent = `Se încarcă ${pending.length} fotografii...`

    try {
        for (const [index, photo] of pending.entries()) {
            photo.status = 'uploading'
            photo.progress = 0
            photo.error = ''
            updateSelectedPhotoStatus(photo)
            showUploadProgress(0, `Fotografia ${index + 1}/${pending.length}: se transmite...`)

            try {
                const formData = new FormData()
                formData.append('file', photo.file)
                const result = await uploadWithProgress(
                    withEventAccess(`/upload/${encodeURIComponent(eventSlug)}`),
                    formData,
                    percent => {
                        photo.progress = percent
                        photo.status = percent >= 100 ? 'processing' : 'uploading'
                        updateSelectedPhotoStatus(photo)
                        showUploadProgress(
                            percent,
                            percent >= 100
                                ? `Fotografia ${index + 1}/${pending.length}: trimisă, se procesează...`
                                : `Fotografia ${index + 1}/${pending.length}: se transmite...`
                        )
                    }
                )
                if (result.outcome === 'confirmed') {
                    markSelectedPhotoUploaded(photo)
                    succeeded++
                    continue
                }

                if (result.outcome === 'uncertain') setGalleryRecovery(photo.file, true)
                photo.status = state.unconfirmedUploads.has(photo.file) ? 'uncertain' : 'error'
                photo.error = result.message
                if (photo.status === 'uncertain') uncertain++
                else rejected++
                updateSelectedPhotoStatus(photo)
                if (result.rateLimited) {
                    paused = true
                    break
                }
            } catch (err) {
                photo.status = 'error'
                photo.error = err.message || 'Încărcarea a eșuat.'
                updateSelectedPhotoStatus(photo)
                rejected++
            }
        }

        message.textContent = uncertain || rejected
            ? `Încărcate: ${succeeded}. Respinse: ${rejected}. Neconfirmate: ${uncertain}.`
            : `${succeeded} fotografii încărcate cu succes.`
        if (uncertain) {
            message.textContent += ` ${CHECK_GALLERY}`
        }
        if (paused) {
            message.textContent += ' Lotul a fost suspendat. Continuă manual când butonul de trimitere redevine disponibil.'
            showUploadProgress(getCurrentProgress(), 'Lot suspendat')
        } else {
            showUploadProgress(100, uncertain || rejected ? 'Încărcare finalizată parțial' : 'Gata')
        }
        if (succeeded) void loadGallery(true)
    } finally {
        document.body.classList.remove('uploading')
        galleryButton.disabled = false
        retakeButton.disabled = false
        updateSendButton()
        renderSelectedPhotos()
    }
}

function uploadResponse(status, responseText, getHeader) {
    if (status >= 200 && status < 300) {
        let data
        try {
            data = JSON.parse(responseText)
        } catch {
            return { outcome: 'uncertain', message: UNCONFIRMED_MESSAGE }
        }

        const id = data?.media?.id
        const validId = typeof id === 'string' && id.length === 36 && MEDIA_UUID.test(id)
        if (data?.success === true && validId) return { outcome: 'confirmed', data }
        if (data?.success === false) {
            return { outcome: 'rejected', message: 'Serverul a respins încărcarea.' }
        }
    } else if (status >= 400 && status < 500 && status !== 408) {
        if (status === 429) {
            pauseUploads(getHeader('Retry-After'))
            return {
                outcome: 'rejected',
                rateLimited: true,
                message: 'Momentan sunt multe încărcări în desfășurare. Reîncearcă atunci când butonul redevine disponibil.'
            }
        }
        if (status === 413) {
            const code = getHeader('X-Upload-Error')
            const message = Object.hasOwn(UPLOAD_LIMIT_MESSAGES, code)
                ? UPLOAD_LIMIT_MESSAGES[code] : 'Fișierul depășește limita permisă.'
            return { outcome: 'rejected', message }
        }
        const messages = {
            400: 'Serverul a respins fișierul. Verifică dacă este valid și într-un format acceptat.',
            404: 'Evenimentul sau codul de acces nu mai este valid.',
            422: 'Serverul a respins cererea de încărcare.'
        }
        return { outcome: 'rejected', message: messages[status] || 'Serverul a respins încărcarea.' }
    }

    return { outcome: 'uncertain', message: UNCONFIRMED_MESSAGE }
}

export async function retakeCapture() {
    if (state.mediaRecorder || state.videoStarting || document.body.classList.contains('uploading')) {
        return
    }

    resetCapturedMedia()

    const message =
        document.getElementById(
            'message'
        )

    message.hidden = false
    message.textContent = ''

    await startCamera()
}

function uploadWithProgress(
    url,
    formData,
    onProgress
) {
    return new Promise(
        resolve => {
            const xhr =
                new XMLHttpRequest()
            const started = perfStart()
            let transferFinished = null

            xhr.upload.onprogress =
                event => {
                    if (
                        !event.lengthComputable ||
                        event.total <= 0
                    ) {
                        return
                    }

                    const percent =
                        Math.min(
                            100,
                            Math.round(
                                (
                                    event.loaded /
                                    event.total
                                ) * 100
                            )
                        )

                    onProgress(percent)
                }

            xhr.upload.onload = () => {
                transferFinished = perfStart()
                perfRecord('upload_transfer', started)
            }

            xhr.onload = () => {
                const result = uploadResponse(xhr.status, xhr.responseText, name => xhr.getResponseHeader?.(name))
                let outcome = 'http_error'
                if (xhr.status >= 200 && xhr.status < 300) {
                    outcome = result.outcome === 'confirmed' ? 'ok' : result.outcome
                }
                perfRecord('upload_after_transfer', transferFinished, outcome)
                perfRecord('upload_total', started, outcome)
                resolve(result)
            }

            const interrupted = outcome => {
                perfRecord('upload_total', started, outcome)
                resolve({ outcome: 'uncertain', message: UNCONFIRMED_MESSAGE })
            }
            xhr.onerror = () => interrupted('network_error')
            xhr.onabort = () => interrupted('aborted')
            xhr.ontimeout = () => interrupted('timeout')

            try {
                xhr.open('POST', url, true)
                xhr.send(formData)
            } catch {
                interrupted('network_error')
            }
        }
    )
}

function showUploadProgress(
    percent,
    label
) {
    const container =
        document.getElementById(
            'uploadProgress'
        )

    const bar =
        document.getElementById(
            'uploadProgressBar'
        )

    const percentLabel =
        document.getElementById(
            'uploadProgressPercent'
        )

    const textLabel =
        document.getElementById(
            'uploadProgressLabel'
        )

    const safePercent =
        Math.max(
            0,
            Math.min(100, percent)
        )

    container.hidden = false
    bar.style.width =
        `${safePercent}%`

    percentLabel.textContent =
        `${safePercent}%`

    textLabel.textContent =
        label
}

function getCurrentProgress() {
    const value =
        parseInt(
            document.getElementById(
                'uploadProgressPercent'
            )?.textContent ||
            '0',
            10
        )

    return Number.isFinite(value)
        ? value
        : 0
}

function hideUploadProgress() {
    const container =
        document.getElementById(
            'uploadProgress'
        )

    const bar =
        document.getElementById(
            'uploadProgressBar'
        )

    const percentLabel =
        document.getElementById(
            'uploadProgressPercent'
        )

    const textLabel =
        document.getElementById(
            'uploadProgressLabel'
        )

    container.hidden = true
    bar.style.width = '0%'
    percentLabel.textContent = '0%'
    textLabel.textContent =
        'Se încarcă...'
}

function resetCapturedMedia() {
    setGalleryRecovery(state.capturedFile, false)
    state.capturedFile = null
    state.recordedChunks = []
    clearSelectedPhotos()

    document.getElementById(
        'galleryFileInput'
    ).value = ''

    const retakeButton =
        document.getElementById(
            'btnRetake'
        )

    const viewfinder =
        document.getElementById(
            'viewfinder'
        )

    const preview =
        document.getElementById(
            'preview'
        )

    const previewVideo =
        document.getElementById(
            'previewVideo'
        )

    retakeButton.disabled = false

    preview.style.display = 'none'
    preview.removeAttribute('src')

    previewVideo.pause()
    previewVideo.removeAttribute('src')
    previewVideo.load()
    previewVideo.style.display = 'none'
    clearPreviewObjectUrl()

    viewfinder.style.display = 'block'

    document.body.classList.remove(
        'capture-ready'
    )

    hideUploadProgress()
}
