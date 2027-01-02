import assert from 'node:assert/strict'
import test from 'node:test'

import { state } from '../static/js/state.js?v=8'
import {
    handleGalleryFileChange,
    openGalleryPicker,
    removeSelectedPhoto,
    bindSelectedPhotoPreviewEvents,
    validateGalleryFile
} from '../static/js/gallery_upload.js'
import { retakeCapture, sendFile } from '../static/js/upload.js'
import {
    clearPreviewObjectUrl,
    clearSelectionPreviewUrls,
    replacePreviewObjectUrl
} from '../static/js/preview_urls.js?v=2'
import { startCamera } from '../static/js/camera.js?v=19'
import { takePhoto } from '../static/js/photo.js'
import { loadGallery, refreshGallery } from '../static/js/gallery.js?v=12'
import { updateSendButton } from '../static/js/upload_cooldown.js?v=1'

const MEDIA_ID = 'eaa7df25-8f72-4561-ae47-05bb65a18cb8'
const CONFIRMED = JSON.stringify({ success: true, media: { id: MEDIA_ID } })
const EMPTY_GALLERY = { items: [], pagination: { limit: 30, offset: 0, has_more: false, next_offset: null } }

function deferred() {
    let resolve
    const promise = new Promise(complete => { resolve = complete })
    return { promise, resolve }
}

function selectedFile(name, type, size = 1024) {
    return new File([new Uint8Array(size)], name, { type })
}

function mockElement() {
    const classes = new Set()
    return {
        children: [],
        files: [],
        value: 'previous selection',
        style: {},
        hidden: false,
        disabled: false,
        textContent: '',
        src: '',
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            contains: name => classes.has(name)
        },
        append(...nodes) { this.children.push(...nodes) },
        appendChild(node) { this.children.push(node) },
        replaceChildren(...nodes) { this.children = [...nodes] },
        setAttribute(name, value) { this[name] = value },
        removeAttribute(name) { delete this[name] },
        addEventListener(name, handler) { this.listeners ||= {}; this.listeners[name] = handler },
        click() { this.clicks = (this.clicks || 0) + 1; this.listeners?.click?.() },
        pause() {},
        load() {},
        set innerHTML(value) { this.children = [] }
    }
}

function mockPage() {
    const classes = new Set()
    const elements = Object.fromEntries(
        [
            'galleryFileInput', 'btnUploadFromGallery',
            'btnSend', 'btnRetake', 'message',
            'viewfinder', 'preview', 'previewVideo',
            'photoSelection', 'photoSelectionGrid', 'photoSelectionCount',
            'selectedPhotoModal', 'selectedPhotoPreviewImage',
            'closeSelectedPhotoPreview',
            'uploadProgress', 'uploadProgressBar',
            'uploadProgressPercent', 'uploadProgressLabel',
            'galleryGrid', 'galleryEmpty', 'galleryMessage', 'btnLoadMore', 'btnRefreshGallery'
        ].map(id => [id, mockElement()])
    )
    elements.btnRefreshGallery.hidden = true

    const originalDocument = globalThis.document
    const originalUrl = globalThis.URL
    const documentListeners = {}
    const revoked = []
    let nextUrl = 1

    globalThis.document = {
        hidden: true,
        body: {
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name)
            }
        },
        getElementById: id => elements[id],
        createElement: () => mockElement(),
        addEventListener: (name, handler) => { documentListeners[name] = handler }
    }
    globalThis.URL = {
        createObjectURL: () => `blob:test-${nextUrl++}`,
        revokeObjectURL: url => revoked.push(url)
    }

    return {
        elements,
        classes,
        revoked,
        documentListeners,
        restore() {
            clearPreviewObjectUrl()
            clearSelectionPreviewUrls()
            state.capturedFile = null
            state.selectedPhotos = []
            state.unconfirmedUploads.clear()
            state.stream = null
            state.isRecording = false
            updateSendButton()
            globalThis.document = originalDocument
            globalThis.URL = originalUrl
        }
    }
}

test('a late second shutter click can neither replace a 503 capture nor be cleared by its upload', async t => {
    for (const status of [503, 200]) {
        await t.test(`HTTP ${status}`, async () => {
            const page = mockPage()
            const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest,
                ImageCapture: globalThis.ImageCapture }
            const frames = [deferred(), deferred()]
            let started = 0
            let request
            const track = { stop() {} }
            state.stream = { getTracks: () => [track], getVideoTracks: () => [track] }
            globalThis.window = { EVENT_SLUG: 'event', ImageCapture: true }
            globalThis.ImageCapture = class {
                async getPhotoCapabilities() { return {} }
                takePhoto() { return frames[started++].promise }
            }
            globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
            globalThis.XMLHttpRequest = class {
                upload = {}
                open() {}
                send(form) { request = { file: form.get('file'), xhr: this } }
            }
            const respond = () => {
                request.xhr.status = status
                request.xhr.responseText = CONFIRMED
                request.xhr.onload()
            }
            try {
                const first = takePhoto()
                const late = takePhoto()
                frames[0].resolve(new Blob(['first'], { type: 'image/jpeg' }))
                await first
                const upload = sendFile()
                assert.equal(request.file, state.capturedFile)
                if (status === 503) {
                    respond()
                    await upload
                }
                frames[1].resolve(new Blob(['second'], { type: 'image/jpeg' }))
                await late
                const currentBeforeConfirmation = state.capturedFile
                if (status === 200) {
                    respond()
                    await upload
                    if (state.galleryLoading) await loadGallery()
                    assert.equal(state.capturedFile,
                        currentBeforeConfirmation === request.file ? null : currentBeforeConfirmation)
                    assert.equal(currentBeforeConfirmation, request.file)
                    assert.deepEqual(page.revoked, ['blob:test-1'])
                } else {
                    assert.equal(state.capturedFile, request.file)
                    assert.deepEqual(page.revoked, [])
                }
                assert.equal(started, 1)
            } finally {
                page.restore()
                Object.assign(globalThis, originals)
            }
        })
    }
})

test('confirmation clears only the file sent, even if a different media preview is current', async () => {
    const page = mockPage()
    const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
    let xhr
    const first = selectedFile('first.jpg', 'image/jpeg')
    const current = selectedFile('current.mp4', 'video/mp4')
    globalThis.window = { EVENT_SLUG: 'event' }
    globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
    globalThis.XMLHttpRequest = class {
        upload = {}
        open() {}
        send(form) {
            assert.equal(form.get('file'), first)
            xhr = this
        }
    }

    try {
        state.capturedFile = first
        const upload = sendFile()
        state.capturedFile = current
        page.elements.previewVideo.src = replacePreviewObjectUrl(current)
        xhr.status = 200
        xhr.responseText = CONFIRMED
        xhr.onload()
        await upload
        if (state.galleryLoading) await loadGallery()
        assert.equal(state.capturedFile, current)
        assert.equal(page.elements.previewVideo.src, 'blob:test-1')
        assert.deepEqual(page.revoked, [])
        assert.equal(page.elements.btnSend.disabled, false)
    } finally {
        page.restore()
        Object.assign(globalThis, originals)
    }
})

test('a confirmed upload queues a refresh behind an active gallery request', async () => {
    const page = mockPage()
    const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
    const first = deferred()
    const requests = []
    globalThis.window = { EVENT_SLUG: 'event' }
    globalThis.fetch = url => {
        requests.push(url)
        if (requests.length === 1) return first.promise
        return Promise.resolve({ ok: true, json: async () => EMPTY_GALLERY })
    }
    globalThis.XMLHttpRequest = class {
        upload = {}
        open() {}
        send() {
            this.status = 200
            this.responseText = CONFIRMED
            this.onload()
        }
    }
    try {
        state.capturedFile = selectedFile('photo.jpg', 'image/jpeg')
        const loading = loadGallery(true)
        await sendFile()
        assert.equal(requests.length, 1)
        assert.equal(page.classes.has('uploading'), false)
        first.resolve({ ok: true, json: async () => EMPTY_GALLERY })
        await loading
        assert.equal(requests.length, 2)
        assert.ok(requests.every(url => new URLSearchParams(url.split('?')[1]).get('offset') === '0'))
    } finally {
        page.restore()
        Object.assign(globalThis, originals)
    }
})

test('failed automatic refresh after a confirmed upload offers manual recovery', async () => {
    const page = mockPage()
    const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
    const requests = []
    globalThis.window = { EVENT_SLUG: 'event' }
    globalThis.fetch = url => {
        const request = deferred()
        requests.push({ ...request, url })
        return request.promise
    }
    globalThis.XMLHttpRequest = class {
        upload = {}
        open() {}
        send() {
            this.status = 200
            this.responseText = CONFIRMED
            this.onload()
        }
    }

    try {
        state.capturedFile = selectedFile('photo.jpg', 'image/jpeg')
        await sendFile()
        assert.equal(state.capturedFile, null)
        assert.equal(state.unconfirmedUploads.size, 0)
        assert.equal(requests.length, 1)
        const automaticRefresh = loadGallery()
        requests[0].resolve({ ok: false, json: async () => ({ detail: 'unavailable' }) })
        await automaticRefresh
        assert.equal(page.elements.btnRefreshGallery.hidden, false)
        assert.match(page.elements.galleryMessage.textContent, /Lista poate fi veche/)
        assert.equal(requests.length, 1)

        const manualRefresh = refreshGallery()
        assert.equal(requests.length, 2)
        const item = { id: MEDIA_ID, content_type: 'image/jpeg' }
        requests[1].resolve({
            ok: true,
            json: async () => ({
                items: [item],
                pagination: { limit: 30, offset: 0, has_more: false, next_offset: null }
            })
        })
        await manualRefresh
        assert.equal(page.elements.galleryGrid.children.length, 1)
        assert.equal(page.elements.galleryMessage.textContent, 'Galeria a fost actualizată.')
        assert.equal(page.elements.btnRefreshGallery.hidden, true)
        assert.equal(requests.length, 2)
    } finally {
        page.restore()
        Object.assign(globalThis, originals)
    }
})

test('manual refresh leaves a 503 capture unresolved until confirmation or explicit discard', async t => {
    for (const action of ['confirm', 'discard']) {
        await t.test(action, async () => {
            const page = mockPage()
            const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
            const photo = selectedFile('photo.jpg', 'image/jpeg')
            let uploads = 0
            globalThis.window = { EVENT_SLUG: 'event' }
            globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
            globalThis.XMLHttpRequest = class {
                upload = {}
                open() {}
                send() {
                    this.status = ++uploads === 1 ? 503 : 200
                    this.responseText = CONFIRMED
                    this.onload()
                }
            }
            try {
                state.capturedFile = photo
                await sendFile()
                assert.equal(page.elements.btnRefreshGallery.hidden, false)
                await refreshGallery()
                assert.equal(page.elements.galleryMessage.textContent, 'Galeria a fost actualizată.')
                assert.equal(page.elements.btnRefreshGallery.hidden, false)
                assert.equal(state.capturedFile, photo)
                assert.equal(uploads, 1)
                if (action === 'confirm') {
                    await sendFile()
                    await loadGallery()
                } else await retakeCapture()
                assert.equal(state.capturedFile, null)
                assert.equal(page.elements.btnRefreshGallery.hidden, true)
            } finally {
                page.restore()
                Object.assign(globalThis, originals)
            }
        })
    }
})

test('gallery selection accepts supported types and enforces size limits', () => {
    for (const [name, type, kind] of [
        ['a.jpg', 'image/jpeg', 'image'],
        ['a.png', 'image/png', 'image'],
        ['a.webp', 'image/webp', 'image'],
        ['a.mp4', 'video/mp4', 'video'],
        ['a.webm', 'video/webm', 'video']
    ]) {
        assert.equal(validateGalleryFile(selectedFile(name, type)).kind, kind)
    }

    assert.equal(validateGalleryFile({
        name: 'large.jpg', type: 'image/jpeg', size: 25 * 1024 * 1024
    }).kind, 'image')
    assert.match(validateGalleryFile({
        name: 'large.jpg', type: 'image/jpeg', size: 25 * 1024 * 1024 + 1
    }).error, /25 MB/)
    assert.equal(validateGalleryFile({
        name: 'large.mp4', type: 'video/mp4', size: 250 * 1024 * 1024
    }).kind, 'video')
    assert.match(validateGalleryFile({
        name: 'large.mp4', type: 'video/mp4', size: 250 * 1024 * 1024 + 1
    }).error, /250 MB/)
    assert.match(validateGalleryFile(selectedFile('iphone.heic', 'image/heic')).error, /HEIC/)
    assert.match(validateGalleryFile(selectedFile('iphone.mov', 'video/quicktime')).error, /MOV/)
    assert.match(validateGalleryFile(selectedFile('wrong.gif', 'image/gif')).error, /Format neacceptat/)
    assert.match(validateGalleryFile(selectedFile('wrong.jpg', 'image/png')).error, /Format neacceptat/)
    assert.match(validateGalleryFile({ name: 'empty.jpg', type: 'image/jpeg', size: 0 }).error, /gol/)
})

test('cancel and invalid files leave the camera and selected media unchanged', () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput
    const track = { stopped: false, stop() { this.stopped = true } }
    state.stream = { getTracks: () => [track] }

    try {
        openGalleryPicker()
        assert.equal(input.clicks, 1)
        assert.equal(input.value, '')

        input.value = 'old'
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(input.value, '')
        assert.equal(state.capturedFile, null)
        assert.equal(track.stopped, false)

        input.files = [selectedFile('iphone.heic', 'image/heic')]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.capturedFile, null)
        assert.equal(track.stopped, false)
        assert.match(page.elements.message.textContent, /HEIC/)
    } finally {
        page.restore()
    }
})

test('selected photo has a removable preview and Refă permits reselecting it', async () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput
    const file = selectedFile('photo.jpg', 'image/jpeg')
    const track = { stopped: false, stop() { this.stopped = true } }
    state.stream = { getTracks: () => [track] }

    try {
        input.files = [file]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.capturedFile, null)
        assert.equal(state.selectedPhotos[0].file, file)
        assert.equal(track.stopped, true)
        assert.equal(page.elements.photoSelectionGrid.children[0].children[0].children[0].src, 'blob:test-1')
        assert.equal(page.elements.viewfinder.style.display, 'none')
        assert.equal(page.classes.has('capture-ready'), true)
        assert.equal(page.classes.has('photo-selection-ready'), true)
        assert.equal(page.elements.btnRetake.textContent, 'Anulează selecția')
        assert.equal(input.value, '')

        await retakeCapture()
        assert.equal(state.capturedFile, null)
        assert.equal(state.selectedPhotos.length, 0)
        assert.deepEqual(page.revoked, ['blob:test-1'])
        assert.equal(page.classes.has('capture-ready'), false)
        assert.equal(page.elements.btnRetake.textContent, 'Refă')

        openGalleryPicker()
        assert.equal(input.clicks, 1)
        input.files = [file]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.selectedPhotos[0].file, file)
        assert.equal(page.elements.photoSelectionGrid.children[0].children[0].children[0].src, 'blob:test-2')
    } finally {
        page.restore()
    }
})

test('recording and upload prevent opening or replacing the selected file', () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput

    try {
        state.isRecording = true
        openGalleryPicker()
        input.files = [selectedFile('photo.jpg', 'image/jpeg')]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(input.clicks, undefined)
        assert.equal(state.capturedFile, null)

        state.isRecording = false
        page.classes.add('uploading')
        openGalleryPicker()
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(input.clicks, undefined)
        assert.equal(state.capturedFile, null)

        page.classes.delete('uploading')
        state.capturedFile = selectedFile('previous.png', 'image/png')
        openGalleryPicker()
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(input.clicks, undefined)
        assert.equal(state.capturedFile.name, 'previous.png')
    } finally {
        page.restore()
    }
})

test('selected photo can be enlarged and closes before its URL is revoked', async () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput
    try {
        input.files = [selectedFile('detail.jpg', 'image/jpeg')]
        handleGalleryFileChange({ currentTarget: input })
        bindSelectedPhotoPreviewEvents()
        page.elements.photoSelectionGrid.children[0].children[0].click()
        assert.equal(page.elements.selectedPhotoModal.classList.contains('is-open'), true)
        assert.equal(page.elements.selectedPhotoPreviewImage.src, 'blob:test-1')

        page.documentListeners.keydown({ key: 'Escape' })
        assert.equal(page.elements.selectedPhotoModal.classList.contains('is-open'), false)
        page.elements.photoSelectionGrid.children[0].children[0].click()
        await removeSelectedPhoto(state.selectedPhotos[0].id)
        assert.equal(page.elements.selectedPhotoModal.classList.contains('is-open'), false)
        assert.equal(page.elements.selectedPhotoPreviewImage.src, undefined)
        assert.deepEqual(page.revoked, ['blob:test-1'])
    } finally {
        page.restore()
    }
})

test('selection enforces ten photos, validates each file, and allows removal', async () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput

    try {
        input.files = Array.from({ length: 11 }, (_, index) =>
            selectedFile(`photo-${index}.jpg`, 'image/jpeg')
        )
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.selectedPhotos.length, 0)
        assert.match(page.elements.message.textContent, /maximum 10/)

        input.files = [
            selectedFile('good.jpg', 'image/jpeg'),
            selectedFile('bad.heic', 'image/heic')
        ]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.selectedPhotos.length, 1)
        assert.match(page.elements.message.textContent, /HEIC/)
        const selectedId = state.selectedPhotos[0].id
        await removeSelectedPhoto(selectedId)
        assert.equal(state.selectedPhotos.length, 0)
        assert.deepEqual(page.revoked, ['blob:test-1'])
        assert.equal(page.classes.has('capture-ready'), false)

        input.files = [
            selectedFile('good.jpg', 'image/jpeg'),
            selectedFile('movie.mp4', 'video/mp4')
        ]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.selectedPhotos.length, 0)
        assert.match(page.elements.message.textContent, /singur videoclip/)
    } finally {
        page.restore()
    }
})

test('exactly ten photos can be selected without starting an upload', async () => {
    const page = mockPage()
    const input = page.elements.galleryFileInput
    try {
        input.files = Array.from({ length: 10 }, (_, index) =>
            selectedFile(`photo-${index}.jpg`, 'image/jpeg')
        )
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(state.selectedPhotos.length, 10)
        assert.equal(page.elements.photoSelectionGrid.children.length, 10)
        await retakeCapture()
        assert.equal(page.revoked.length, 10)
    } finally {
        page.restore()
    }
})

test('batch upload retains uncertain and rejected photos and retries only pending files', async () => {
    const page = mockPage()
    const originalWindow = globalThis.window
    const originalXhr = globalThis.XMLHttpRequest
    const originalFetch = globalThis.fetch
    const files = ['one.jpg', 'two.png', 'three.webp', 'four.jpg'].map((name, index) =>
        selectedFile(name, ['image/jpeg', 'image/png', 'image/webp', 'image/jpeg'][index])
    )
    const responses = [
        [201, CONFIRMED],
        [200, '{}'],
        [422, '{}'],
        [200, CONFIRMED],
        [503, '{}'],
        [200, CONFIRMED],
        [200, CONFIRMED]
    ]
    const requests = []
    const processingSnapshots = []

    globalThis.window = { EVENT_SLUG: 'event', EVENT_ACCESS: 'access-code' }
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => EMPTY_GALLERY
    })
    globalThis.XMLHttpRequest = class {
        upload = {}
        open(method, url) {
            assert.equal(method, 'POST')
            this.url = url
        }
        send(formData) {
            requests.push({ url: this.url, name: formData.get('file').name })
            const [status, responseText] = responses.shift()
            queueMicrotask(() => {
                this.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 })
                this.upload.onprogress({ lengthComputable: true, loaded: 100, total: 100 })
                processingSnapshots.push(
                    state.selectedPhotos.find(photo => photo.name === formData.get('file').name).status
                )
                this.status = status
                this.responseText = responseText
                this.onload()
            })
        }
    }

    try {
        page.elements.galleryFileInput.files = files
        handleGalleryFileChange({ currentTarget: page.elements.galleryFileInput })
        assert.equal(state.selectedPhotos.length, 4)
        assert.equal(page.elements.photoSelectionGrid.children.length, 4)
        assert.equal(requests.length, 0)

        const firstSend = sendFile()
        await sendFile()
        await firstSend

        assert.equal(requests.length, 4)
        assert.deepEqual(processingSnapshots, Array(4).fill('processing'))
        assert.deepEqual(requests.map(request => request.name), files.map(file => file.name))
        assert.ok(requests.every(request => request.url === '/upload/event?access=access-code'))
        assert.deepEqual(state.selectedPhotos.map(photo => photo.status), [
            'success', 'uncertain', 'error', 'success'
        ])
        assert.equal(state.selectedPhotos[0].file, null)
        assert.equal(state.selectedPhotos[1].file, files[1])
        assert.equal(state.selectedPhotos[2].file, files[2])
        assert.equal(state.selectedPhotos[3].file, null)
        assert.deepEqual(page.revoked, ['blob:test-1', 'blob:test-4'])
        assert.equal(page.elements.btnSend.textContent, 'Reîncearcă')
        assert.match(state.selectedPhotos[1].elements.status.textContent, /Salvarea nu a putut fi confirmată/)
        assert.match(state.selectedPhotos[2].elements.status.textContent, /Eroare/)
        assert.match(page.elements.message.textContent, /Respinse: 1. Neconfirmate: 1/)
        assert.equal(page.elements.btnRefreshGallery.hidden, false)

        await sendFile()
        assert.equal(requests.length, 6)
        assert.deepEqual(requests.slice(4).map(request => request.name), [files[1].name, files[2].name])
        assert.equal(state.selectedPhotos[1].file, files[1])
        assert.equal(page.elements.btnRefreshGallery.hidden, false)

        await sendFile()
        assert.equal(requests.length, 7)
        assert.equal(requests[6].name, files[1].name)
        assert.ok(state.selectedPhotos.every(photo => photo.status === 'success'))
        assert.ok(state.selectedPhotos.every(photo => photo.file === null))
        assert.equal(page.elements.btnSend.disabled, true)
        assert.equal(page.elements.btnRefreshGallery.hidden, true)
        assert.deepEqual(page.revoked, ['blob:test-1', 'blob:test-4', 'blob:test-3', 'blob:test-2'])

        await retakeCapture()
        assert.equal(state.selectedPhotos.length, 0)
        assert.equal(page.elements.btnSend.disabled, false)
    } finally {
        page.restore()
        globalThis.window = originalWindow
        globalThis.XMLHttpRequest = originalXhr
        globalThis.fetch = originalFetch
    }
})

test('429 honors Retry-After and permits only manual continuation', async t => {
    const now = Date.UTC(2024, 0, 1)
    for (const [label, header, delay] of [
        ['two seconds', '2', 2000],
        ['longer delay', '45', 45000],
        ['missing header', null, 2000],
        ['invalid header', '-1', 2000],
        ['unrepresentable delay', '99999999999999999999999', 2000],
        ['future HTTP-date', new Date(now + 6000).toUTCString(), 6000],
        ['expired HTTP-date', new Date(now - 1000).toUTCString(), 0]
    ]) await t.test(label, async t => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
        const page = mockPage()
        const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
        const file = selectedFile('photo.jpg', 'image/jpeg')
        let requests = 0
        globalThis.window = { EVENT_SLUG: 'event', EVENT_ACCESS: 'access-code' }
        globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
        globalThis.XMLHttpRequest = class {
            upload = {}
            open() {}
            getResponseHeader(name) {
                assert.equal(name, 'Retry-After')
                return header
            }
            send() {
                this.status = ++requests === 1 ? 429 : 200
                this.responseText = CONFIRMED
                this.onload()
            }
        }
        try {
            page.elements.galleryFileInput.files = [file]
            handleGalleryFileChange({ currentTarget: page.elements.galleryFileInput })
            await sendFile()
            assert.equal(requests, 1)
            assert.equal(state.selectedPhotos[0].file, file)
            assert.equal(state.selectedPhotos[0].status, 'error')
            assert.match(state.selectedPhotos[0].error, /multe încărcări/)
            if (delay) {
                assert.equal(page.elements.btnSend.disabled, true)
                assert.match(page.elements.btnSend.textContent, new RegExp(`${delay / 1000} s$`))
                t.mock.timers.tick(delay - 1)
                await sendFile()
                assert.equal(requests, 1)
                assert.equal(page.elements.btnSend.disabled, true)
                t.mock.timers.tick(1)
            }
            assert.equal(page.elements.btnSend.disabled, false)
            assert.equal(requests, 1)
            await sendFile()
            await loadGallery()
            assert.equal(requests, 2)
            assert.equal(state.selectedPhotos[0].status, 'success')
        } finally {
            page.restore()
            Object.assign(globalThis, originals)
        }
    })
})

test('batch pauses at each 429 and sends neither confirmed files nor automatic retries for uncertain results', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2024, 0, 1) })
    const page = mockPage()
    const originals = { window: globalThis.window, fetch, XMLHttpRequest: globalThis.XMLHttpRequest }
    const files = ['first.jpg', 'second.jpg', 'third.jpg', 'last.jpg'].map(name =>
        selectedFile(name, 'image/jpeg')
    )
    const requests = []
    const responses = [[200], [429, '2'], [429, '4'], [503], ['network error'], [200]]
    globalThis.window = { EVENT_SLUG: 'event' }
    globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
    globalThis.XMLHttpRequest = class {
        upload = {}
        open() {}
        getResponseHeader() { return this.retryAfter }
        send(form) {
            requests.push(form.get('file'))
            const [status, retryAfter] = responses.shift()
            if (status === 'network error') {
                this.onerror()
                return
            }
            this.status = status
            this.retryAfter = retryAfter
            this.responseText = CONFIRMED
            this.onload()
        }
    }
    try {
        page.elements.galleryFileInput.files = files
        handleGalleryFileChange({ currentTarget: page.elements.galleryFileInput })
        await sendFile()
        assert.deepEqual(requests, files.slice(0, 2))
        assert.deepEqual(state.selectedPhotos.map(photo => photo.status), ['success', 'error', 'pending', 'pending'])
        assert.match(page.elements.message.textContent, /Lotul a fost suspendat/)
        t.mock.timers.tick(2000)
        assert.equal(requests.length, 2)
        await sendFile()
        assert.deepEqual(requests, [files[0], files[1], files[1]])
        t.mock.timers.tick(3999)
        await sendFile()
        assert.equal(requests.length, 3)
        t.mock.timers.tick(1)
        await sendFile()
        await loadGallery()
        assert.deepEqual(requests, [files[0], files[1], files[1], files[1], files[2], files[3]])
        assert.deepEqual(state.selectedPhotos.map(photo => photo.file), [null, files[1], files[2], null])
        assert.deepEqual(state.selectedPhotos.map(photo => photo.status),
            ['success', 'uncertain', 'uncertain', 'success'])
        t.mock.timers.tick(10000)
        assert.equal(requests.length, 6)
    } finally {
        page.restore()
        Object.assign(globalThis, originals)
    }
})

test('reset or removing the last photo clears countdown UI but preserves the event cooldown', async t => {
    for (const [label, discard] of [
        ['reset', retakeCapture], ['remove', () => removeSelectedPhoto(state.selectedPhotos[0].id)]
    ]) await t.test(label, async t => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2024, 0, 1) })
        const page = mockPage()
        const originals = { window: globalThis.window, XMLHttpRequest: globalThis.XMLHttpRequest, fetch }
        const input = page.elements.galleryFileInput
        let requests = 0
        globalThis.window = { EVENT_SLUG: 'event' }
        globalThis.fetch = async () => ({ ok: true, json: async () => EMPTY_GALLERY })
        globalThis.XMLHttpRequest = class {
            upload = {}
            open() {}
            getResponseHeader() { return '2' }
            send() {
                this.status = ++requests === 1 ? 429 : 200
                this.responseText = CONFIRMED
                this.onload()
            }
        }
        try {
            input.files = [selectedFile('one.jpg', 'image/jpeg')]
            handleGalleryFileChange({ currentTarget: input })
            await sendFile()
            await discard()
            assert.equal(state.selectedPhotos.length, 0)
            assert.equal(page.elements.btnSend.textContent, 'Trimite')
            const lookup = t.mock.method(document, 'getElementById')
            t.mock.timers.tick(1000)
            assert.equal(lookup.mock.callCount(), 0)
            input.files = [selectedFile('two.jpg', 'image/jpeg')]
            handleGalleryFileChange({ currentTarget: input })
            await sendFile()
            assert.equal(requests, 1)
            assert.match(page.elements.btnSend.textContent, /1 s/)
            t.mock.timers.tick(1000)
            assert.equal(page.elements.btnSend.disabled, false)
            await sendFile()
            await loadGallery()
            assert.equal(requests, 2)
        } finally {
            page.restore()
            Object.assign(globalThis, originals)
        }
    })
})

test('camera request finishing after a file selection releases its stream', async () => {
    const page = mockPage()
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    let provideStream
    const pendingStream = new Promise(resolve => { provideStream = resolve })
    const track = { stopped: false, stop() { this.stopped = true } }

    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { mediaDevices: { getUserMedia: () => pendingStream } }
    })
    globalThis.document.hidden = false

    try {
        const starting = startCamera()
        state.capturedFile = selectedFile('photo.jpg', 'image/jpeg')
        provideStream({ getTracks: () => [track] })
        await starting
        assert.equal(track.stopped, true)
        assert.equal(state.stream, null)
    } finally {
        page.restore()
        if (originalNavigator) {
            Object.defineProperty(globalThis, 'navigator', originalNavigator)
        } else {
            delete globalThis.navigator
        }
    }
})

test('video preview is shown and a failed upload retains the selected file', async () => {
    const page = mockPage()
    const originalWindow = globalThis.window
    const originalXhr = globalThis.XMLHttpRequest
    const input = page.elements.galleryFileInput
    const file = selectedFile('video.mp4', 'video/mp4')
    let requestUrl

    globalThis.window = { EVENT_SLUG: 'event', EVENT_ACCESS: 'access-code' }
    globalThis.XMLHttpRequest = class {
        upload = {}
        status = 500
        responseText = '{"detail":"Upload respins"}'
        open(method, url) { requestUrl = url; assert.equal(method, 'POST') }
        send() { this.onload() }
    }

    try {
        input.files = [file]
        handleGalleryFileChange({ currentTarget: input })
        assert.equal(page.elements.previewVideo.src, 'blob:test-1')
        assert.equal(page.elements.previewVideo.style.display, 'block')
        assert.equal(page.elements.viewfinder.style.display, 'none')

        await sendFile()
        assert.equal(requestUrl, '/upload/event?access=access-code')
        assert.equal(state.capturedFile, file)
        assert.equal(page.elements.btnSend.disabled, false)
        assert.equal(page.elements.btnRetake.disabled, false)
        assert.equal(page.classes.has('uploading'), false)
        assert.match(page.elements.message.textContent, /Fișierul poate fi deja salvat/)
        assert.deepEqual(page.revoked, [])
    } finally {
        page.restore()
        globalThis.window = originalWindow
        globalThis.XMLHttpRequest = originalXhr
    }
})

test('capture is cleared only after an explicit upload confirmation', async t => {
    const cases = [
        ['valid HTTP 200', 200, CONFIRMED, 'confirmed'],
        ['valid HTTP 201', 201, CONFIRMED, 'confirmed'],
        ['HTML', 200, '<html>OK</html>', 'uncertain'],
        ['malformed JSON', 200, '{"success":', 'uncertain'],
        ['empty body', 200, '', 'uncertain'],
        ['empty JSON', 200, '{}', 'uncertain'],
        ['JSON null', 200, 'null', 'uncertain'],
        ['explicit rejection', 200, JSON.stringify({ success: false, media: { id: MEDIA_ID } }), 'rejected'],
        ['incorrect success type', 200, JSON.stringify({ success: 'true', media: { id: MEDIA_ID } }), 'uncertain'],
        ['missing media', 200, '{"success":true}', 'uncertain'],
        ['missing ID', 200, '{"success":true,"media":{}}', 'uncertain'],
        ['blank ID', 200, '{"success":true,"media":{"id":" "}}', 'uncertain']
    ]
    for (const id of [null, {}, [], true, 0, 1, 1.5, 9007199254740992, '', '12', '..', '/',
        'media-72', MEDIA_ID.toUpperCase(), MEDIA_ID.replaceAll('-', ''), `{${MEDIA_ID}}`,
        `${MEDIA_ID}\n`, MEDIA_ID.replace('e', '\u0000'), MEDIA_ID.replace('e', '\ud800')]) {
        cases.push([`invalid ID ${JSON.stringify(id)}`, 200,
            JSON.stringify({ success: true, media: { id } }), 'uncertain'])
    }
    for (const status of [400, 413, 422, 500, 503]) {
        cases.push([`HTTP ${status}`, status, CONFIRMED,
            status < 500 ? 'rejected' : 'uncertain'])
    }
    for (const event of ['error', 'abort', 'timeout']) {
        cases.push([`XHR ${event}`, 0, '', 'uncertain', event])
    }

    for (const [label, status, responseText, outcome, event = 'load'] of cases) {
        await t.test(label, async () => {
            const page = mockPage()
            const { window, XMLHttpRequest, fetch } = globalThis
            const photo = selectedFile('capture.jpg', 'image/jpeg')
            let uploads = 0
            let galleryLoads = 0
            globalThis.window = { EVENT_SLUG: 'event' }
            globalThis.fetch = async () => {
                galleryLoads++
                return { ok: true, json: async () => EMPTY_GALLERY }
            }
            globalThis.XMLHttpRequest = class {
                upload = {}
                open() {}
                send(formData) {
                    uploads++
                    assert.equal(formData.get('file'), photo)
                    this.status = status
                    this.responseText = responseText
                    queueMicrotask(() => this[`on${event}`]())
                }
            }

            try {
                state.capturedFile = photo
                page.classes.add('capture-ready')
                page.elements.preview.src = replacePreviewObjectUrl(photo)
                await sendFile()
                if (state.galleryLoading) await loadGallery()
                assert.equal(uploads, 1)
                assert.equal(page.classes.has('uploading'), false)
                assert.equal(page.elements.btnSend.disabled, false)
                assert.equal(page.elements.btnRetake.disabled, false)
                assert.equal(page.elements.btnRefreshGallery.hidden, outcome !== 'uncertain')
                if (outcome === 'confirmed') {
                    assert.equal(galleryLoads, 1)
                    assert.equal(state.capturedFile, null)
                    assert.deepEqual(page.revoked, ['blob:test-1'])
                    assert.match(page.elements.message.textContent, /cu succes/)
                } else {
                    assert.equal(galleryLoads, 0)
                    assert.equal(state.capturedFile, photo)
                    assert.equal(page.elements.preview.src, 'blob:test-1')
                    assert.deepEqual(page.revoked, [])
                    assert.equal(page.classes.has('capture-ready'), true)
                    assert.equal(page.elements.uploadProgressLabel.textContent,
                        outcome === 'uncertain' ? 'Salvare neconfirmată' : 'Încărcare respinsă')
                    if (outcome === 'uncertain') {
                        assert.match(page.elements.message.textContent, /Actualizează galeria înainte/)
                        assert.match(page.elements.message.textContent, /poate fi deja salvat/)
                    }
                }
            } finally {
                page.restore()
                Object.assign(globalThis, { window, XMLHttpRequest, fetch })
            }
        })
    }
})

test('413 shows the known limit reason without relaying raw server details', async t => {
    for (const [code, message] of [
        ['upload_bytes_limit', /încărcare este prea mare/],
        ['image_resolution_limit', /Rezoluția fotografiei/],
        ['jpeg_processing_limit', /JPEG necesită prea multă memorie/],
        ['unknown_limit', /depășește limita permisă/],
        [null, /depășește limita permisă/]
    ]) await t.test(String(code), async () => {
        const page = mockPage()
        const originals = { window: globalThis.window, XMLHttpRequest: globalThis.XMLHttpRequest }
        const photo = selectedFile('photo.jpg', 'image/jpeg')
        globalThis.window = { EVENT_SLUG: 'event' }
        globalThis.XMLHttpRequest = class {
            upload = {}
            open() {}
            getResponseHeader(name) {
                assert.equal(name, 'X-Upload-Error')
                return code
            }
            send() {
                this.status = 413
                this.responseText = '<html>internal detail</html>'
                this.onload()
            }
        }
        try {
            state.capturedFile = photo
            await sendFile()
            assert.equal(state.capturedFile, photo)
            assert.match(page.elements.message.textContent, message)
            assert.doesNotMatch(page.elements.message.textContent, /internal detail/)
        } finally {
            page.restore()
            Object.assign(globalThis, originals)
        }
    })
})
