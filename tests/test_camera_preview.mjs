import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { state } from '../static/js/state.js?v=8'
import { coverVideoSize, flipCamera, selectCamera, startCamera, stopCamera } from '../static/js/camera.js?v=19'
import { retakeCapture } from '../static/js/upload.js'
import { takePhoto } from '../static/js/photo.js'
import { toggleVideo } from '../static/js/video.js'
import { clearPreviewObjectUrl } from '../static/js/preview_urls.js?v=2'

function classes() {
    const values = new Set()
    return {
        add: (...names) => names.forEach(name => values.add(name)),
        remove: (...names) => names.forEach(name => values.delete(name)),
        contains: name => values.has(name),
        toggle(name, force) { if (force) values.add(name); else values.delete(name) }
    }
}

function element() {
    const listeners = new Map()
    return {
        classList: classes(), style: {}, children: [], hidden: false,
        textContent: '', readyState: 0, videoWidth: 0, videoHeight: 0,
        addEventListener(name, callback) {
            if (!listeners.has(name)) listeners.set(name, new Set())
            listeners.get(name).add(callback)
        },
        removeEventListener(name, callback) { listeners.get(name)?.delete(callback) },
        emit(name) { return [...(listeners.get(name) || [])].map(callback => callback()) },
        appendChild(child) { this.children.push(child) },
        replaceChildren() { this.children = [] },
        set innerHTML(value) { this.children = [] },
        setAttribute(name, value) { this[name] = value },
        removeAttribute(name) { delete this[name] },
        pause() {}, load() {}, play: async () => {}
    }
}

function stream(deviceId, facingMode) {
    const track = {
        stopped: false,
        stop() { this.stopped = true },
        getSettings: () => ({ deviceId, facingMode })
    }
    return {
        track,
        getTracks: () => [track],
        getVideoTracks: () => [track]
    }
}

function setup(getUserMedia, useFrameCallback = false, ios = false) {
    const oldDocument = globalThis.document
    const oldWindow = globalThis.window
    const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const ids = [
        'viewfinder', 'cameraCanvas', 'cameraSelector', 'message', 'preview', 'previewVideo',
        'galleryFileInput', 'btnSend', 'btnRetake', 'photoSelectionGrid',
        'photoSelection', 'uploadProgress', 'uploadProgressBar',
        'uploadProgressPercent', 'uploadProgressLabel', 'selectedPhotoModal',
        'selectedPhotoPreviewImage', 'galleryModal', 'btnRecord', 'btnCapture',
        'btnFlip', 'btnUploadFromGallery', 'galleryGrid', 'galleryEmpty',
        'galleryMessage', 'btnLoadMore', 'btnRefreshGallery'
    ]
    const elements = Object.fromEntries(ids.map(id => [id, element()]))
    elements.cameraCanvas.getBoundingClientRect = () => ({ width: 398, height: 531 })
    elements.cameraCanvas.draws = []
    elements.cameraCanvas.getContext = () => ({
        setTransform() {},
        drawImage: (...args) => elements.cameraCanvas.draws.push(args)
    })
    const viewfinder = elements.viewfinder
    let attachedStream = null
    Object.defineProperty(viewfinder, 'srcObject', {
        get: () => attachedStream,
        set(value) {
            attachedStream = value
            viewfinder.readyState = 0
            viewfinder.videoWidth = 0
            viewfinder.videoHeight = 0
        }
    })
    if (useFrameCallback) {
        viewfinder.requestVideoFrameCallback = callback => {
            viewfinder.frameCallback = callback
            return 1
        }
        viewfinder.cancelVideoFrameCallback = () => { viewfinder.frameCallback = null }
    }
    const documentEvents = element()
    globalThis.document = {
        hidden: false,
        body: { classList: classes() },
        addEventListener: documentEvents.addEventListener,
        getElementById: id => elements[id],
        querySelector: selector => selector === '.media-frame'
            ? { getBoundingClientRect: () => ({ width: 398, height: 531 }) }
            : null,
        createElement: tag => {
            if (tag !== 'canvas') return element()
            return {
                getContext: () => ({ translate() {}, scale() {}, drawImage() {} }),
                toBlob: callback => callback(new Blob(['photo'], { type: 'image/jpeg' }))
            }
        }
    }
    globalThis.window = { devicePixelRatio: 1, addEventListener() {} }
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: ios ? 'iPhone Safari' : 'Desktop', mediaDevices: { getUserMedia, enumerateDevices: async () => [] } }
    })
    state.stream = null
    state.capturedFile = null
    state.selectedPhotos = []
    state.facingMode = 'environment'
    state.selectedCameraId = null
    state.availableCameras = []
    state.isRecording = false
    state.mediaRecorder = null
    state.recordedChunks = []
    state.unconfirmedUploads.clear()

    return {
        elements,
        visibility(hidden) {
            document.hidden = hidden
            return Promise.all(documentEvents.emit('visibilitychange'))
        },
        ready(width = 640, height = 480) {
            viewfinder.readyState = 2
            viewfinder.videoWidth = width
            viewfinder.videoHeight = height
            viewfinder.emit('loadeddata')
        },
        restore() {
            stopCamera()
            clearPreviewObjectUrl()
            state.capturedFile = null
            state.selectedPhotos = []
            state.unconfirmedUploads.clear()
            globalThis.document = oldDocument
            globalThis.window = oldWindow
            if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator)
            else delete globalThis.navigator
        }
    }
}

async function tick() { await new Promise(resolve => setImmediate(resolve)) }

let lifecycleFixture = 0

async function postUploadFixture(t) {
    const cameraRequests = []
    const page = setup(constraints => new Promise((resolve, reject) => {
        cameraRequests.push({ audio: constraints.audio, resolve, reject })
    }))
    const originals = { fetch, XMLHttpRequest: globalThis.XMLHttpRequest, ImageCapture: globalThis.ImageCapture }
    t.after(() => {
        page.restore()
        Object.assign(globalThis, originals)
    })

    const media = { id: 'eaa7df25-8f72-4561-ae47-05bb65a18cb8', content_type: 'image/jpeg' }
    let galleryLoads = 0
    let saved = false
    let xhr
    globalThis.window.EVENT_SLUG = 'test-event'
    globalThis.window.ImageCapture = true
    globalThis.ImageCapture = class {
        async getPhotoCapabilities() { return {} }
        async takePhoto() { return new Blob(['photo'], { type: 'image/jpeg' }) }
    }
    globalThis.fetch = async () => {
        galleryLoads++
        return {
            ok: true,
            json: async () => ({
                items: saved ? [media] : [],
                pagination: { limit: 30, offset: 0, has_more: false, next_offset: null }
            })
        }
    }
    globalThis.XMLHttpRequest = class {
        upload = {}
        open() {}
        send(form) {
            this.file = form.get('file')
            xhr = this
        }
    }

    const readyCamera = async (index, source) => {
        cameraRequests[index].resolve(source)
        await tick()
        page.ready()
        await tick()
    }
    await import(`../static/js/app.js?post-upload=${++lifecycleFixture}`)
    const initial = stream('initial', 'environment')
    await readyCamera(0, initial)
    assert.equal(state.stream, initial)
    const [capture] = page.elements.btnCapture.emit('click')
    await capture
    const photo = state.capturedFile
    assert.ok(photo)
    assert.equal(initial.track.stopped, true)
    const [upload] = page.elements.btnSend.emit('click')
    assert.equal(xhr.file, photo)

    const respond = async (status = 200) => {
        saved = status === 200
        xhr.status = status
        xhr.responseText = saved ? JSON.stringify({ success: true, media }) : '{}'
        xhr.onload()
        await tick()
    }
    return { page, cameraRequests, readyCamera, photo, upload, respond, galleryLoads: () => galleryLoads }
}

test('confirmed upload restores preview when its pending camera request was interrupted by backgrounding', async t => {
    const fixture = await postUploadFixture(t)
    const { page, cameraRequests, readyCamera, upload, respond } = fixture
    await respond()
    assert.equal(state.capturedFile, null)
    assert.equal(document.body.classList.contains('uploading'), true)
    assert.deepEqual(cameraRequests.map(request => request.audio), [false, false])

    await page.visibility(true)
    const returning = page.visibility(false)
    await tick()
    assert.equal(cameraRequests.length, 2)
    await returning
    assert.equal(document.body.classList.contains('uploading'), true)

    const abandoned = stream('abandoned', 'environment')
    cameraRequests[1].resolve(abandoned)
    await tick()
    assert.equal(abandoned.track.stopped, true)
    assert.equal(document.body.classList.contains('uploading'), false)
    assert.deepEqual(cameraRequests.map(request => request.audio), [false, false, false])

    const restored = stream('restored', 'environment')
    await readyCamera(2, restored)
    await upload
    assert.equal(fixture.galleryLoads(), 2)
    assert.equal(state.stream, restored)
    assert.equal(restored.track.stopped, false)
    const [capture] = page.elements.btnCapture.emit('click')
    await capture
    assert.ok(state.capturedFile)
    assert.notEqual(state.capturedFile, fixture.photo)
    assert.equal(restored.track.stopped, true)
    assert.doesNotMatch(page.elements.message.textContent, /Camera nu este disponibilă/)
})

test('confirmed upload with a visible page reuses the active preview on foreground notification', async t => {
    const { page, cameraRequests, readyCamera, upload, respond } = await postUploadFixture(t)
    await respond()
    const restarted = stream('restarted', 'environment')
    await readyCamera(1, restarted)
    await upload

    const foreground = page.visibility(false)
    await tick()
    assert.equal(cameraRequests.length, 2)
    await foreground
    assert.equal(state.stream, restarted)
    assert.equal(state.capturedFile, null)
    assert.equal(restarted.track.stopped, false)
})

test('post-upload camera request that settles while hidden waits for a later return', async t => {
    const { page, cameraRequests, readyCamera, upload, respond } = await postUploadFixture(t)
    await respond()
    await page.visibility(true)
    const abandoned = stream('abandoned in background', 'environment')
    cameraRequests[1].resolve(abandoned)
    await upload
    assert.equal(abandoned.track.stopped, true)
    assert.equal(cameraRequests.length, 2)
    assert.equal(state.stream, null)
    assert.equal(state.capturedFile, null)

    const returning = page.visibility(false)
    const restored = stream('restored on return', 'environment')
    await readyCamera(2, restored)
    await returning
    assert.equal(state.stream, restored)
    assert.equal(cameraRequests.length, 3)
})

test('unconfirmed upload across visibility changes keeps the capture and does not restart the camera', async t => {
    const { page, cameraRequests, upload, respond, photo, galleryLoads } = await postUploadFixture(t)
    const preview = page.elements.preview.src
    await page.visibility(true)
    await page.visibility(false)
    await respond(503)
    await upload

    assert.equal(cameraRequests.length, 1)
    assert.equal(state.capturedFile, photo)
    assert.equal(state.unconfirmedUploads.has(photo), true)
    assert.equal(page.elements.preview.src, preview)
    assert.equal(galleryLoads(), 1)
})

test('interrupted post-upload restart preserves a newer capture', async t => {
    const { page, cameraRequests, upload, respond, photo } = await postUploadFixture(t)
    await respond()
    await page.visibility(true)
    await page.visibility(false)
    const current = new File(['new capture'], 'new.jpg', { type: 'image/jpeg' })
    state.capturedFile = current
    document.body.classList.add('capture-ready')
    page.elements.preview.src = 'blob:new-capture'
    const abandoned = stream('abandoned', 'environment')
    cameraRequests[1].resolve(abandoned)
    await upload

    assert.equal(abandoned.track.stopped, true)
    assert.equal(cameraRequests.length, 2)
    assert.equal(state.capturedFile, current)
    assert.notEqual(state.capturedFile, photo)
    assert.equal(page.elements.preview.src, 'blob:new-capture')
})

test('interrupted post-upload restart leaves a newer camera request alone', async t => {
    for (const outcome of ['pending', 'ready', 'unavailable']) {
        await t.test(outcome, async t => {
            const { page, cameraRequests, readyCamera, upload, respond } = await postUploadFixture(t)
            await respond()
            await page.visibility(true)
            await page.visibility(false)
            const newerRequest = startCamera()
            const newerStream = stream('newer', 'environment')
            if (outcome === 'ready') {
                await readyCamera(2, newerStream)
                await newerRequest
            } else if (outcome === 'unavailable') {
                cameraRequests[2].reject(new Error('Cameră mai nouă indisponibilă'))
                await newerRequest
            }

            const abandoned = stream('abandoned', 'environment')
            cameraRequests[1].resolve(abandoned)
            await upload
            assert.equal(abandoned.track.stopped, true)
            assert.equal(cameraRequests.length, 3)
            if (outcome === 'pending') {
                assert.equal(state.stream, null)
                await readyCamera(2, newerStream)
                await newerRequest
            }
            if (outcome === 'unavailable') {
                assert.equal(state.stream, null)
                assert.match(page.elements.message.textContent, /Cameră mai nouă indisponibilă/)
            } else {
                assert.equal(state.stream, newerStream)
                assert.equal(newerStream.track.stopped, false)
            }
        })
    }
})

test('camera failures after confirmation preserve the upload and do not cause retry loops', async t => {
    for (const stage of ['permission denied on restart', 'hardware unavailable during restoration']) {
        await t.test(stage, async t => {
            const { page, cameraRequests, upload, respond, galleryLoads } = await postUploadFixture(t)
            await respond()
            if (stage === 'permission denied on restart') {
                cameraRequests[1].reject(new DOMException('Permission denied', 'NotAllowedError'))
            } else {
                await page.visibility(true)
                await page.visibility(false)
                const abandoned = stream('abandoned', 'environment')
                cameraRequests[1].resolve(abandoned)
                await tick()
                assert.equal(abandoned.track.stopped, true)
                cameraRequests[2].reject(new DOMException('Camera unavailable', 'NotReadableError'))
            }
            await upload
            await tick()
            assert.equal(cameraRequests.length, stage === 'permission denied on restart' ? 2 : 3)
            assert.equal(state.stream, null)
            assert.equal(state.capturedFile, null)
            assert.equal(state.unconfirmedUploads.size, 0)
            assert.equal(galleryLoads(), 2)
            assert.equal(page.elements.galleryGrid.children.length, 1)
            assert.match(page.elements.message.textContent, /Nu am putut accesa camera/)
            assert.equal(document.body.classList.contains('uploading'), false)
        })
    }
})

async function recordingStartupFixture(t) {
    const sources = ['initial', 'delayed recording', 'restored'].map(id => stream(id, 'environment'))
    let resolveRecording
    let rejectRecording
    const recordingMedia = new Promise((resolve, reject) => {
        resolveRecording = resolve
        rejectRecording = reject
    })
    const requests = []
    const page = setup(constraints => {
        requests.push(constraints.audio)
        return constraints.audio ? recordingMedia : Promise.resolve(sources[requests.length === 1 ? 0 : 2])
    })
    t.after(() => page.restore())
    await import(`../static/js/app.js?recording-recovery=${++lifecycleFixture}`)
    await tick()
    page.ready()
    await tick()
    assert.equal(state.stream, sources[0])
    const [recording] = page.elements.btnRecord.emit('click')
    assert.deepEqual(requests, [false, true])
    return { page, sources, requests, recording, resolveRecording, rejectRecording }
}

test('returning before cancelled recording startup settles restores the camera preview', async t => {
    const { page, sources, requests, recording, resolveRecording } = await recordingStartupFixture(t)
    await page.visibility(true)
    await page.visibility(false)
    assert.deepEqual(requests, [false, true])
    resolveRecording(sources[1])
    await tick()
    assert.equal(sources[1].track.stopped, true)
    assert.deepEqual(requests, [false, true, false])
    await page.visibility(false)
    assert.deepEqual(requests, [false, true, false])
    page.ready()
    await recording
    assert.equal(state.stream, sources[2])
    assert.equal(state.isRecording, false)
    assert.equal(state.videoStarting, false)
    assert.doesNotMatch(page.elements.message.textContent, /Camera nu este disponibilă/)
})

test('cancelled recording stays stopped in the background and resumes preview only on return', async t => {
    const { page, sources, requests, recording, resolveRecording } = await recordingStartupFixture(t)
    await page.visibility(true)
    resolveRecording(sources[1])
    await recording
    assert.deepEqual(requests, [false, true])
    assert.equal(state.stream, null)
    assert.equal(state.videoStarting, false)
    assert.equal(sources[0].track.stopped, true)
    assert.equal(sources[1].track.stopped, true)
    assert.equal(page.elements.message.textContent, '')

    const returning = page.visibility(false)
    await tick()
    assert.deepEqual(requests, [false, true, false])
    page.ready()
    await returning
    assert.equal(state.stream, sources[2])
})

test('cancelled recording preserves an unconfirmed capture or the selected-photo mode', async t => {
    for (const mode of ['unconfirmed capture', 'selected photos']) await t.test(mode, async t => {
        const { page, sources, requests, recording, resolveRecording } = await recordingStartupFixture(t)
        const photo = new File(['kept'], 'photo.jpg', { type: 'image/jpeg' })
        await page.visibility(true)
        await page.visibility(false)
        if (mode === 'unconfirmed capture') {
            state.capturedFile = photo
            state.unconfirmedUploads.add(photo)
            page.elements.preview.src = 'blob:kept-photo'
        } else {
            state.selectedPhotos = [{ file: photo }]
            document.body.classList.add('photo-selection-ready')
        }
        document.body.classList.add('capture-ready')
        page.elements.message.textContent = 'Fișierul este disponibil pentru reîncercare.'

        resolveRecording(sources[1])
        await recording
        assert.deepEqual(requests, [false, true])
        assert.equal(sources[1].track.stopped, true)
        assert.equal(state.stream, null)
        assert.equal(page.elements.message.textContent, 'Fișierul este disponibil pentru reîncercare.')
        if (mode === 'unconfirmed capture') {
            assert.equal(state.capturedFile, photo)
            assert.equal(state.unconfirmedUploads.has(photo), true)
            assert.equal(page.elements.preview.src, 'blob:kept-photo')
        } else {
            assert.equal(state.selectedPhotos[0].file, photo)
        }
    })
})

test('stale recording startup leaves a newer camera request alone', async t => {
    for (const ready of [false, true]) await t.test(ready ? 'new preview is ready' : 'new preview is pending', async t => {
        const { page, sources, requests, recording, resolveRecording } = await recordingStartupFixture(t)
        await page.visibility(true)
        await page.visibility(false)
        const next = startCamera()
        await tick()
        if (ready) {
            page.ready()
            await next
        }
        page.elements.message.textContent = 'Cameră nouă'
        resolveRecording(sources[1])
        await recording
        assert.equal(state.isRecording, false)
        assert.equal(state.mediaRecorder, null)
        assert.equal(sources[1].track.stopped, true)
        assert.deepEqual(requests, [false, true, false])
        assert.equal(page.elements.message.textContent, 'Cameră nouă')
        if (!ready) {
            assert.equal(state.stream, null)
            page.ready()
            await next
        }
        assert.equal(state.stream, sources[2])
        assert.equal(sources[2].track.stopped, false)
    })
})

test('microphone permission denial keeps the existing unavailable-camera feedback', async t => {
    const { page, requests, recording, rejectRecording } = await recordingStartupFixture(t)
    rejectRecording(new DOMException('Permission denied', 'NotAllowedError'))
    await recording
    assert.deepEqual(requests, [false, true])
    assert.equal(state.stream, null)
    assert.equal(state.isRecording, false)
    assert.equal(state.videoStarting, false)
    assert.equal(page.elements.message.textContent, 'Camera nu este disponibilă.')
})

test('camera container has fixed geometry and video stays hidden until first frame', async () => {
    const css = readFileSync(new URL('../static/css/camera.css', import.meta.url), 'utf8')
    assert.match(css, /\.media-frame\s*\{[^}]*aspect-ratio:\s*3\s*\/\s*4/s)
    assert.match(css, /#viewfinder\s*\{[^}]*opacity:\s*0/s)
    assert.match(css, /#viewfinder\s*\{[^}]*object-fit:\s*cover/s)
    const source = stream('main', 'environment')
    const page = setup(async () => source, true)
    try {
        const starting = startCamera()
        await tick()
        assert.equal(page.elements.viewfinder.srcObject, source)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.equal(state.stream, null)
        page.ready(1080, 1920)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        page.elements.viewfinder.frameCallback()
        await starting
        assert.equal(document.body.classList.contains('camera-ready'), true)
        assert.equal(state.stream, source)
        assert.equal(page.elements.viewfinder.style.width, '100%')
        assert.ok(parseFloat(page.elements.viewfinder.style.height) > 100)
        page.elements.viewfinder.videoWidth = 1920
        page.elements.viewfinder.videoHeight = 1080
        page.elements.viewfinder.emit('resize')
        assert.ok(parseFloat(page.elements.viewfinder.style.width) > 100)
        assert.equal(page.elements.viewfinder.style.height, '100%')
    } finally { page.restore() }
})

test('explicit video geometry covers portrait and landscape streams without distortion', () => {
    const portrait = coverVideoSize(398, 531, 1080, 1920)
    assert.equal(portrait.width, 100)
    assert.ok(portrait.height > 133 && portrait.height < 134)
    assert.ok(Math.abs((portrait.width * 398) / (portrait.height * 531) - 1080 / 1920) < 0.001)
    const landscape = coverVideoSize(398, 531, 1920, 1080)
    assert.equal(landscape.height, 100)
    assert.ok(landscape.width > 237 && landscape.width < 238)
    assert.ok(Math.abs((landscape.width * 398) / (landscape.height * 531) - 1920 / 1080) < 0.001)
})

test('iPhone camera presents a proportionally cropped canvas before it becomes visible', async () => {
    const source = stream('front', 'user')
    const page = setup(async () => source, true, true)
    try {
        const starting = startCamera()
        await tick()
        page.ready(1080, 1920)
        page.elements.viewfinder.frameCallback()
        await starting
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.equal(document.body.classList.contains('camera-canvas-ready'), true)
        assert.equal(page.elements.cameraCanvas.draws.length, 1)
        assert.equal(page.elements.cameraCanvas.width, 398)
        assert.equal(page.elements.cameraCanvas.height, 531)
        stopCamera()
        assert.equal(document.body.classList.contains('camera-canvas-ready'), false)
        assert.equal(source.track.stopped, true)
    } finally { page.restore() }
})

test('recording camera restart receives audio and keeps cover geometry', async () => {
    const source = stream('main', 'environment')
    let requested
    const page = setup(async constraints => { requested = constraints; return source })
    try {
        const starting = startCamera({ withAudio: true })
        await tick(); page.ready(1080, 1920); await starting
        assert.equal(requested.audio, true)
        assert.ok(parseFloat(page.elements.viewfinder.style.height) > 100)
        assert.equal(state.stream, source)
    } finally { page.restore() }
})

test('switching front and rear cameras hides the old frame and preserves mirroring', async () => {
    const sources = [stream('main', 'environment'), stream('front', 'user'), stream('main', 'environment')]
    let index = 0
    const page = setup(async () => sources[index++])
    try {
        const first = startCamera()
        await tick(); page.ready(); await first
        const front = flipCamera()
        await tick()
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.equal(sources[0].track.stopped, true)
        page.ready(); await front
        assert.equal(page.elements.viewfinder.classList.contains('unmirror'), true)
        const rear = flipCamera()
        await tick(); page.ready(); await rear
        assert.equal(page.elements.viewfinder.classList.contains('unmirror'), false)
        assert.equal(state.stream, sources[2])
    } finally { page.restore() }
})

test('camera selection and photography work after the new frame is ready', async () => {
    const sources = [stream('main', 'environment'), stream('wide', 'environment')]
    const calls = []
    const page = setup(async constraints => {
        calls.push(constraints)
        return sources[calls.length - 1]
    })
    const oldImageCapture = globalThis.ImageCapture
    try {
        const first = startCamera()
        await tick(); page.ready(); await first
        const switching = selectCamera('wide')
        await tick()
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.deepEqual(calls[1].video.deviceId, { exact: 'wide' })
        page.ready(); await switching
        assert.equal(state.stream, sources[1])
        globalThis.window.ImageCapture = true
        globalThis.ImageCapture = class {
            async getPhotoCapabilities() { return {} }
            async takePhoto() { return new Blob(['photo'], { type: 'image/jpeg' }) }
        }
        await takePhoto()
        assert.equal(state.capturedFile.type, 'image/jpeg')
        assert.equal(state.stream, null)
    } finally {
        page.restore()
        if (oldImageCapture === undefined) delete globalThis.ImageCapture
        else globalThis.ImageCapture = oldImageCapture
    }
})

test('switching camera or explicitly resetting invalidates an unfinished photo', async t => {
    for (const [label, change] of [['switch', () => selectCamera('wide')], ['reset', retakeCapture]]) {
        await t.test(label, async () => {
            const replacement = stream('wide', 'environment')
            const page = setup(async () => replacement)
            const originalCapture = globalThis.ImageCapture
            let finish
            globalThis.window.ImageCapture = true
            globalThis.ImageCapture = class {
                async getPhotoCapabilities() { return {} }
                takePhoto() { return new Promise(resolve => { finish = resolve }) }
            }
            try {
                const original = stream('main', 'environment')
                state.stream = original
                const photo = takePhoto()
                await tick()
                const changing = change()
                await tick()
                page.ready()
                await changing
                finish(new Blob(['late'], { type: 'image/jpeg' }))
                await photo
                assert.equal(original.track.stopped, true)
                assert.equal(state.capturedFile, null)
                assert.equal(state.photoCapture, null)
                assert.equal(state.stream, replacement)
                assert.equal(replacement.track.stopped, false)
            } finally {
                page.restore()
                globalThis.ImageCapture = originalCapture
            }
        })
    }
})

test('switching to recording discards a pending photo and protects video finalization', async () => {
    const page = setup(async () => stream('audio-camera', 'environment'))
    const originals = { ImageCapture: globalThis.ImageCapture, MediaRecorder: globalThis.MediaRecorder }
    let finish
    let shots = 0
    globalThis.window.ImageCapture = true
    globalThis.ImageCapture = class {
        async getPhotoCapabilities() { return {} }
        takePhoto() {
            shots++
            return new Promise(resolve => { finish = resolve })
        }
    }
    globalThis.MediaRecorder = class {
        static isTypeSupported() { return true }
        mimeType = 'video/mp4'
        start() { this.state = 'recording' }
        stop() { this.state = 'inactive' }
    }
    try {
        state.stream = stream('photo', 'environment')
        const photo = takePhoto()
        await tick()
        const starting = toggleVideo()
        await takePhoto()
        await tick()
        page.ready()
        await starting
        finish(new Blob(['late'], { type: 'image/jpeg' }))
        await photo
        assert.equal(state.capturedFile, null)
        assert.equal(state.isRecording, true)
        const recorder = state.mediaRecorder
        await toggleVideo()
        await takePhoto()
        assert.equal(state.mediaRecorder, recorder)
        recorder.ondataavailable({ data: new Blob(['video'], { type: 'video/mp4' }) })
        recorder.onstop()
        assert.equal(state.capturedFile.type, 'video/mp4')
        assert.equal(await state.capturedFile.text(), 'video')
        assert.equal(shots, 1)
    } finally {
        page.restore()
        Object.assign(globalThis, originals)
    }
})

test('rapid switches discard stale streams and permission errors leave a retry path', async () => {
    let resolveFirst
    const stale = stream('wide', 'environment')
    const latest = stream('tele', 'environment')
    let call = 0
    const page = setup(() => {
        call += 1
        return call === 1
            ? new Promise(resolve => { resolveFirst = resolve })
            : Promise.resolve(latest)
    })
    try {
        const first = selectCamera('wide')
        const second = selectCamera('tele')
        resolveFirst(stale)
        await first
        assert.equal(stale.track.stopped, true)
        await tick()
        page.ready(); await second
        assert.equal(state.stream, latest)
        assert.equal(state.selectedCameraId, 'tele')
    } finally { page.restore() }

    let attempts = 0
    const recovered = stream('main', 'environment')
    const retryPage = setup(async () => {
        attempts += 1
        if (attempts === 1) throw new Error('Permission denied')
        return recovered
    })
    try {
        await startCamera()
        assert.equal(state.stream, null)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.match(retryPage.elements.message.textContent, /Permission denied/)
        const retry = startCamera()
        await tick(); retryPage.ready(); await retry
        assert.equal(state.stream, recovered)
    } finally { retryPage.restore() }
})

test('switching during frame wait cancels the old preview; playback failure releases hardware', async () => {
    const firstStream = stream('main', 'environment')
    const secondStream = stream('front', 'user')
    let calls = 0
    const page = setup(async () => (++calls === 1 ? firstStream : secondStream))
    try {
        const first = startCamera()
        await tick()
        assert.equal(state.stream, null)
        const second = flipCamera()
        await first
        assert.equal(firstStream.track.stopped, true)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        await tick(); page.ready(); await second
        assert.equal(state.stream, secondStream)
    } finally { page.restore() }

    const failedStream = stream('main', 'environment')
    const failedPage = setup(async () => failedStream)
    failedPage.elements.viewfinder.play = async () => { throw new Error('Playback blocked') }
    try {
        await startCamera()
        assert.equal(failedStream.track.stopped, true)
        assert.equal(state.stream, null)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        assert.match(failedPage.elements.message.textContent, /Playback blocked/)
    } finally { failedPage.restore() }
})

test('Refă restarts preview only after a new frame exists', async () => {
    const source = stream('main', 'environment')
    const page = setup(async () => source)
    state.capturedFile = new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })
    document.body.classList.add('capture-ready')
    try {
        const restarting = retakeCapture()
        await tick()
        assert.equal(state.capturedFile, null)
        assert.equal(document.body.classList.contains('camera-ready'), false)
        page.ready(); await restarting
        assert.equal(state.stream, source)
        assert.equal(document.body.classList.contains('camera-ready'), true)
    } finally { page.restore() }
})
