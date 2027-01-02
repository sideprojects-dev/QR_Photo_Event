import { state } from './state.js?v=8'
import { stopCamera } from './camera.js?v=18'
import { replacePreviewObjectUrl } from './preview_urls.js?v=2'
import { updateSendButton } from './upload_cooldown.js?v=1'

export async function takePhoto() {
    if (state.photoCapture || state.videoStarting || state.isRecording || state.mediaRecorder ||
        state.capturedFile || state.selectedPhotos.length ||
        document.body.classList.contains('uploading')) {
        return
    }

    const currentVideoTrack = state.stream?.getVideoTracks()[0]

    if (!currentVideoTrack) {
        document.getElementById('message').textContent =
            'Camera nu este disponibilă.'
        return
    }

    const capture = new AbortController()
    state.photoCapture = capture
    try {
        const blob = await capturePhoto(currentVideoTrack, capture.signal)
        if (capture.signal.aborted || state.capturedFile || state.selectedPhotos.length) return
        setCapturedPhoto(blob)
        stopCamera()
    } catch (err) {
        if (!capture.signal.aborted) {
            document.getElementById('message').textContent = err.message
        }
    } finally {
        if (state.photoCapture === capture) state.photoCapture = null
    }
}

async function capturePhoto(videoTrack, signal) {
    const viewfinder = document.getElementById('viewfinder')
    // The front preview and the saved selfie are each mirrored once.
    if (state.facingMode === 'user') return takePhotoFromVideoFrame(viewfinder, true)

    try {
        const blob = await takePhotoWithImageCapture(videoTrack, signal)
        if (blob) return blob
    } catch (err) {
        signal.throwIfAborted()
        console.warn('ImageCapture a eșuat. Încercăm stream foto high-resolution:', err)
    }

    try {
        signal.throwIfAborted()
        const blob = await takeHighResolutionPhoto(signal)
        if (blob) return blob
    } catch (err) {
        signal.throwIfAborted()
        console.warn('Captura high-resolution a eșuat. Folosim fallback:', err)
    }
    return takePhotoFromVideoFrame(viewfinder, false)
}

async function takePhotoWithImageCapture(videoTrack, signal) {
    if (!('ImageCapture' in window)) {
        return null
    }

    const imageCapture =
        new ImageCapture(videoTrack)

    let photoSettings = undefined

    try {
        const capabilities =
            await imageCapture.getPhotoCapabilities()

        const maxWidth =
            capabilities?.imageWidth?.max

        const maxHeight =
            capabilities?.imageHeight?.max

        if (maxWidth && maxHeight) {
            photoSettings = {
                imageWidth: maxWidth,
                imageHeight: maxHeight
            }
        }
    } catch (err) {
        console.warn(
            'Nu am putut citi capabilitățile foto:',
            err
        )
    }

    signal.throwIfAborted()
    return imageCapture.takePhoto(
        photoSettings
    )
}

async function takeHighResolutionPhoto(signal) {
    const videoConstraints = {
        width: { ideal: 4032 },
        height: { ideal: 3024 }
    }

    if (state.selectedCameraId) {
        videoConstraints.deviceId = {
            exact: state.selectedCameraId
        }
    } else {
        videoConstraints.facingMode = {
            ideal: state.facingMode
        }
    }

    const photoStream =
        await navigator.mediaDevices.getUserMedia({
            video: videoConstraints,
            audio: false
        })

    let stopped = false
    const stopPhotoStream = () => {
        if (stopped) return
        stopped = true
        photoStream.getTracks().forEach(track => track.stop())
    }
    try {
        signal.throwIfAborted()
        signal.addEventListener('abort', stopPhotoStream, { once: true })
        const tempVideo =
            document.createElement('video')

        tempVideo.srcObject =
            photoStream

        tempVideo.playsInline = true
        tempVideo.muted = true

        await tempVideo.play()
        signal.throwIfAborted()
        await waitForVideoReady(tempVideo)

        // Lăsăm câteva cadre pentru auto-expunere / white balance.
        // Unele telefoane livrează primul cadru high-resolution puțin mai întunecat.
        await waitForCameraExposure(tempVideo)
        signal.throwIfAborted()

        const canvas =
            document.createElement('canvas')

        canvas.width =
            tempVideo.videoWidth

        canvas.height =
            tempVideo.videoHeight

        drawVideoFrameToCanvas(
            tempVideo,
            canvas,
            false
        )

        return canvasToBlob(
            canvas,
            'image/jpeg',
            0.95
        )
    } finally {
        signal.removeEventListener('abort', stopPhotoStream)
        stopPhotoStream()
    }
}

async function takePhotoFromVideoFrame(
    video,
    shouldMirror
) {
    const canvas =
        document.createElement('canvas')

    canvas.width =
        video.videoWidth

    canvas.height =
        video.videoHeight

    drawVideoFrameToCanvas(
        video,
        canvas,
        shouldMirror
    )

    return canvasToBlob(
        canvas,
        'image/jpeg',
        0.95
    )
}

function drawVideoFrameToCanvas(
    video,
    canvas,
    shouldMirror
) {
    const ctx =
        canvas.getContext('2d')

    if (shouldMirror) {
        ctx.translate(
            canvas.width,
            0
        )

        ctx.scale(-1, 1)
    }

    ctx.drawImage(
        video,
        0,
        0,
        canvas.width,
        canvas.height
    )
}

async function waitForCameraExposure(video) {
    if (typeof video.requestVideoFrameCallback === 'function') {
        await new Promise(resolve => {
            let remainingFrames = 10

            const waitNextFrame = () => {
                video.requestVideoFrameCallback(() => {
                    remainingFrames -= 1

                    if (remainingFrames <= 0) {
                        resolve()
                        return
                    }

                    waitNextFrame()
                })
            }

            waitNextFrame()
        })

        return
    }

    await new Promise(resolve => {
        setTimeout(resolve, 650)
    })
}

function waitForVideoReady(video) {
    return new Promise(resolve => {
        if (
            video.readyState >= 2 &&
            video.videoWidth > 0
        ) {
            resolve()
            return
        }

        video.addEventListener(
            'loadeddata',
            () => resolve(),
            { once: true }
        )
    })
}

function canvasToBlob(
    canvas,
    type,
    quality
) {
    return new Promise(
        (resolve, reject) => {
            canvas.toBlob(
                blob => {
                    if (!blob) {
                        reject(
                            new Error(
                                'Nu am putut crea fotografia.'
                            )
                        )
                        return
                    }

                    resolve(blob)
                },
                type,
                quality
            )
        }
    )
}

function setCapturedPhoto(blob) {
    const contentType =
        blob.type || 'image/jpeg'

    const extension =
        contentType.includes('png')
            ? 'png'
            : 'jpg'

    state.capturedFile =
        new File(
            [blob],
            `photo.${extension}`,
            { type: contentType }
        )

    showPhotoPreview(blob)
}

export function showPhotoPreview(blob) {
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

    preview.src =
        replacePreviewObjectUrl(blob)

    preview.style.display =
        'block'

    previewVideo.pause()
    previewVideo.removeAttribute(
        'src'
    )
    previewVideo.load()
    previewVideo.style.display =
        'none'

    viewfinder.style.display =
        'none'

    document.body.classList.add(
        'capture-ready'
    )
    updateSendButton()

    document.getElementById(
        'message'
    ).textContent =
        'Fotografia este gata. O poți trimite sau reface.'
}
