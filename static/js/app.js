import { state } from './state.js?v=8'
import {
    restoreCameraPreview,
    startCamera,
    stopCamera,
    flipCamera
} from './camera.js?v=19'

import { takePhoto } from './photo.js?v=18'

import {
    toggleVideo,
    stopRecordingForBackground
} from './video.js?v=18'

import {
    sendFile,
    retakeCapture
} from './upload.js?v=21'

import {
    openGalleryPicker,
    handleGalleryFileChange,
    bindSelectedPhotoPreviewEvents
} from './gallery_upload.js?v=8'

import {
    loadGallery,
    loadMoreGallery,
    refreshGallery,
    closeGalleryModal,
    bindGalleryModalEvents
} from './gallery.js?v=12'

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
        refreshGallery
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

            await restoreCameraPreview()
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
