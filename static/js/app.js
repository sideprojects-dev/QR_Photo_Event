import { state } from './state.js?v=7'
import {
    startCamera,
    stopCamera,
    flipCamera
} from './camera.js?v=17'

import { takePhoto } from './photo.js?v=16'

import {
    toggleVideo,
    stopRecordingForBackground
} from './video.js?v=16'

import {
    sendFile,
    retakeCapture
} from './upload.js?v=17'

import {
    openGalleryPicker,
    handleGalleryFileChange,
    bindSelectedPhotoPreviewEvents
} from './gallery_upload.js?v=5'

import {
    loadGallery,
    loadMoreGallery,
    closeGalleryModal,
    bindGalleryModalEvents
} from './gallery.js?v=10'

function bindControls() {
    document.getElementById(
        'btnFlip'
    )?.addEventListener(
        'click',
        flipCamera
    )

    document.getElementById(
        'btnCapture'
    )?.addEventListener(
        'click',
        takePhoto
    )

    document.getElementById(
        'btnRecord'
    )?.addEventListener(
        'click',
        toggleVideo
    )

    document.getElementById(
        'btnUploadFromGallery'
    )?.addEventListener(
        'click',
        openGalleryPicker
    )

    document.getElementById(
        'galleryFileInput'
    )?.addEventListener(
        'change',
        handleGalleryFileChange
    )

    document.getElementById(
        'btnRetake'
    )?.addEventListener(
        'click',
        retakeCapture
    )

    document.getElementById(
        'btnSend'
    )?.addEventListener(
        'click',
        sendFile
    )

    document.getElementById(
        'btnLoadMore'
    )?.addEventListener(
        'click',
        loadMoreGallery
    )

    document.getElementById('btnRefreshGallery')?.addEventListener(
        'click',
        () => loadGallery(true)
    )

    document.getElementById(
        'btnCloseGallery'
    )?.addEventListener(
        'click',
        closeGalleryModal
    )
}

function bindMediaLifecycle() {
    document.addEventListener(
        'visibilitychange',
        async () => {
            if (document.hidden) {
                if (state.isRecording) {
                    stopRecordingForBackground()
                } else {
                    stopCamera()
                }

                return
            }

            // Dacă avem deja o poză/video făcut, păstrăm preview-ul.
            if (
                state.capturedFile ||
                state.selectedPhotos.length ||
                state.isRecording || state.mediaRecorder || state.videoStarting
            ) {
                return
            }

            await startCamera()
        }
    )

    window.addEventListener(
        'pagehide',
        () => {
            if (state.isRecording) {
                stopRecordingForBackground()
            } else {
                stopCamera()
            }
        }
    )

    window.addEventListener(
        'beforeunload',
        stopCamera
    )
}

async function init() {
    bindControls()
    bindGalleryModalEvents()
    bindSelectedPhotoPreviewEvents()
    bindMediaLifecycle()

    await startCamera()
    await loadGallery(true)
}

init()
