import { state } from './state.js?v=8'
import { withEventAccess } from './guest_access.js?v=1'
import { perfStart, perfRecord } from './perf_monitor.js?v=1'

let loadedItems = []
let currentModalItem = null
let firstThumbnailStarted = null
let firstThumbnailMeasured = false
let firstThumbnailFramePending = false
let galleryLoadId = 0
let activeLoad = null
let pendingRefresh = false
let reportRefresh = false
let refreshFailed = false
const MEDIA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function updateRefreshButton() {
    const button = document.getElementById('btnRefreshGallery')
    if (button) button.hidden = !refreshFailed && state.unconfirmedUploads.size === 0
}

export function setGalleryRecovery(file, unresolved) {
    if (unresolved) state.unconfirmedUploads.add(file)
    else state.unconfirmedUploads.delete(file)
    updateRefreshButton()
}

export function refreshGallery() {
    return loadGallery(true, true)
}

export function loadGallery(reset = false, reportResult = false) {
    const eventSlug = window.EVENT_SLUG
    const grid = document.getElementById('galleryGrid')
    const emptyState = document.getElementById('galleryEmpty')
    const message = document.getElementById('galleryMessage')
    const loadMoreButton = document.getElementById('btnLoadMore')
    if (!eventSlug || !grid || !emptyState || !message || !loadMoreButton) return

    reportRefresh ||= reportResult
    if (activeLoad) {
        if (reset) {
            pendingRefresh = true
            emptyState.style.display = 'none'
            message.textContent = 'Galeria se va actualiza după solicitarea în curs…'
        }
        return activeLoad
    }

    state.galleryLoading = true
    loadMoreButton.disabled = true
    activeLoad = (async () => {
        try {
            do {
                pendingRefresh = false
                await loadGalleryPage(eventSlug, reset, { grid, emptyState, message, loadMoreButton })
                reset = true
            } while (pendingRefresh)
        } finally {
            activeLoad = null
            reportRefresh = false
            state.galleryLoading = false
            loadMoreButton.disabled = false
        }
    })()
    return activeLoad
}

function validateGalleryPage(data, limit, offset) {
    const items = data?.items
    const pagination = data?.pagination
    if (!Array.isArray(items) || items.length > limit ||
        !items.every(item => typeof item?.id === 'string' && item.id.length === 36 &&
            MEDIA_UUID.test(item.id) && typeof item.content_type === 'string' && item.content_type.trim()) ||
        pagination?.limit !== limit || pagination.offset !== offset ||
        typeof pagination.has_more !== 'boolean') {
        throw new Error('Invalid gallery response')
    }

    // The endpoint returns a full page and advances by the requested limit when more items exist.
    const nextOffset = offset + limit
    if (pagination.has_more
        ? items.length !== limit || !Number.isSafeInteger(nextOffset) || pagination.next_offset !== nextOffset
        : pagination.next_offset !== null) {
        throw new Error('Invalid gallery pagination')
    }
}

async function loadGalleryPage(eventSlug, reset, { grid, emptyState, message, loadMoreButton }) {
    const limit = state.galleryPageSize
    const offset = reset ? 0 : state.galleryOffset
    if (reset) {
        galleryLoadId += 1
        firstThumbnailStarted = perfStart()
        firstThumbnailMeasured = false
        firstThumbnailFramePending = false
        perfRecord('gallery_start', firstThumbnailStarted)
        emptyState.style.display = 'none'
    }
    message.textContent = reset && reportRefresh ? 'Se actualizează galeria…' : 'Se încarcă galeria...'

    const listStarted = perfStart()
    let listMeasured = false
    try {
        const response =
            await fetch(
                withEventAccess(`/api/events/${
                    encodeURIComponent(
                        eventSlug
                    )
                }/media?limit=${
                    limit
                }&offset=${
                    offset
                }`)
            )

        if (!response.ok) {
            perfRecord('gallery_list_request', listStarted, 'http_error')
            listMeasured = true
            throw new Error('Gallery request failed')
        }

        const data = await response.json()
        if (pendingRefresh) {
            perfRecord('gallery_list_request', listStarted, 'superseded')
            return
        }
        validateGalleryPage(data, limit, offset)
        const { items, pagination } = data
        perfRecord('gallery_list_request', listStarted, 'ok')
        listMeasured = true

        const tiles = items.map(item => createGalleryItem(item, galleryLoadId))
        if (reset) {
            grid.innerHTML = ''
            loadedItems = []
            refreshFailed = false
            updateRefreshButton()
        }
        loadedItems.push(...items)
        tiles.forEach(tile => grid.appendChild(tile))
        state.galleryHasMore = pagination.has_more
        state.galleryOffset = pagination.next_offset ?? offset + items.length

        emptyState.style.display =
            grid.children.length === 0
                ? 'block'
                : 'none'

        loadMoreButton.style.display =
            state.galleryHasMore
                ? 'block'
                : 'none'

        message.textContent = reset && reportRefresh ? 'Galeria a fost actualizată.' : ''

    } catch {
        if (!listMeasured) perfRecord('gallery_list_request', listStarted, 'error')
        if (pendingRefresh) return
        refreshFailed = true
        updateRefreshButton()
        message.textContent = 'Galeria nu a putut fi actualizată. Lista poate fi veche. Încearcă din nou.'
        loadMoreButton.style.display = 'none'
    }
}

function createGalleryItem(item, loadId) {
    const container =
        document.createElement('div')

    container.className =
        'gallery-item'

    const openButton =
        document.createElement('button')

    openButton.type = 'button'
    openButton.className =
        'gallery-open'

    const isVideo =
        item.content_type?.startsWith(
            'video/'
        )

    if (isVideo) {
        const videoPlaceholder =
            document.createElement('div')

        videoPlaceholder.className =
            'gallery-video-placeholder'

        const playIcon =
            document.createElement('span')

        playIcon.className =
            'gallery-play-icon'

        playIcon.textContent = '▶'

        const label =
            document.createElement('span')

        label.className =
            'gallery-video-label'

        label.textContent = 'Video'

        videoPlaceholder.appendChild(
            playIcon
        )

        videoPlaceholder.appendChild(
            label
        )

        openButton.appendChild(
            videoPlaceholder
        )
    } else {
        const image =
            document.createElement('img')

        const thumbnailStarted = firstThumbnailStarted
        const recordFirstThumbnail = () => {
            if (loadId !== galleryLoadId || firstThumbnailMeasured) return
            firstThumbnailMeasured = true
            perfRecord('gallery_first_thumbnail', thumbnailStarted)
        }

        image.onload = () => {
            if (thumbnailStarted === null) return
            if (loadId !== galleryLoadId || firstThumbnailMeasured || firstThumbnailFramePending) return
            firstThumbnailFramePending = true
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(recordFirstThumbnail)
            } else {
                recordFirstThumbnail()
            }
        }

        image.src =
            withEventAccess(`/media/${
                encodeURIComponent(
                    item.id
                )
            }/thumbnail`)

        image.alt =
            'Fotografie din galerie'

        image.loading = 'lazy'

        openButton.appendChild(image)
    }

    openButton.addEventListener(
        'click',
        () => openGalleryModal(item)
    )

    const downloadLink =
        document.createElement('a')

    downloadLink.className =
        'gallery-item-download'

    downloadLink.href =
        withEventAccess(`/media/${
            encodeURIComponent(
                item.id
            )
        }/download`)

    downloadLink.setAttribute(
        'aria-label',
        isVideo
            ? 'Descarcă videoclipul'
            : 'Descarcă fotografia'
    )

    downloadLink.title =
        'Descarcă'

    downloadLink.textContent = '↓'

    container.appendChild(
        openButton
    )

    container.appendChild(
        downloadLink
    )

    return container
}

export function openGalleryModal(item) {
    const modalStarted = perfStart()
    currentModalItem = item
    const modal =
        document.getElementById(
            'galleryModal'
        )

    const image =
        document.getElementById(
            'galleryModalImage'
        )

    const video =
        document.getElementById(
            'galleryModalVideo'
        )

    const loading =
        document.getElementById(
            'galleryModalLoading'
        )

    const downloadLink =
        document.getElementById(
            'galleryDownload'
        )

    if (
        !modal ||
        !image ||
        !video
    ) {
        return
    }

    const encodedId =
        encodeURIComponent(item.id)

    const originalUrl =
        withEventAccess(`/media/${encodedId}`)

    const previewUrl =
        withEventAccess(`/media/${encodedId}/preview`)

    const downloadUrl =
        withEventAccess(`/media/${encodedId}/download`)

    const isVideo =
        item.content_type?.startsWith(
            'video/'
        )

    if (downloadLink) {
        downloadLink.href =
            downloadUrl
    }

    if (loading) {
        loading.textContent = 'Se încarcă...'
        loading.style.display =
            'block'
    }

    image.style.display = 'none'
    video.style.display = 'none'
    video.onloadedmetadata = null

    if (isVideo) {
        image.removeAttribute('src')

        video.src =
            originalUrl

        const onVideoReady = () => {
            if (loading) {
                loading.style.display =
                    'none'
            }

            video.style.display =
                'block'
        }

        video.onloadedmetadata = onVideoReady

        video.load()

    } else {
        video.pause()
        video.removeAttribute('src')
        video.load()
        image.removeAttribute('src')

        image.onload = () => {
            perfRecord('photo_modal_ready', modalStarted)
            if (loading) {
                loading.style.display =
                    'none'
            }

            image.style.display =
                'block'
        }

        image.onerror = () => {
            perfRecord('photo_modal_ready', modalStarted, 'error')
            if (loading) {
                loading.textContent =
                    'Nu am putut încărca fotografia.'
            }
        }

        image.src =
            previewUrl
    }

    modal.classList.add('is-open')
    modal.setAttribute(
        'aria-hidden',
        'false'
    )

    document.body.classList.add(
        'modal-open'
    )
    updateGalleryNavigation()
}

function loadedPhotos() {
    return loadedItems.filter(item =>
        !item.content_type?.startsWith('video/')
    )
}

function updateGalleryNavigation() {
    const previous = document.getElementById('galleryPrevious')
    const next = document.getElementById('galleryNext')
    const photos = loadedPhotos()
    const index = photos.findIndex(item => item.id === currentModalItem?.id)
    const visible = index >= 0 && photos.length > 1
    previous.hidden = !visible
    next.hidden = !visible
    previous.disabled = index <= 0
    next.disabled = index < 0 || index >= photos.length - 1
}

export function navigateGalleryPhoto(direction) {
    if (!document.getElementById('galleryModal').classList.contains('is-open')) {
        return
    }
    const photos = loadedPhotos()
    const index = photos.findIndex(item => item.id === currentModalItem?.id)
    const nextPhoto = photos[index + direction]
    if (index >= 0 && nextPhoto) openGalleryModal(nextPhoto)
}

export function closeGalleryModal() {
    const modal =
        document.getElementById(
            'galleryModal'
        )

    const image =
        document.getElementById(
            'galleryModalImage'
        )

    const video =
        document.getElementById(
            'galleryModalVideo'
        )

    const loading =
        document.getElementById(
            'galleryModalLoading'
        )

    if (
        !modal ||
        !image ||
        !video
    ) {
        return
    }

    video.pause()
    video.onloadedmetadata = null
    video.removeAttribute('src')
    video.load()

    image.removeAttribute('src')
    image.onload = null
    image.onerror = null

    if (loading) {
        loading.textContent =
            'Se încarcă...'

        loading.style.display =
            'block'
    }

    modal.classList.remove(
        'is-open'
    )

    modal.setAttribute(
        'aria-hidden',
        'true'
    )

    document.body.classList.remove(
        'modal-open'
    )
    currentModalItem = null
}

export async function loadMoreGallery() {
    if (!state.galleryHasMore) {
        return
    }

    await loadGallery(false)
}

export function bindGalleryModalEvents() {
    const modal =
        document.getElementById(
            'galleryModal'
        )

    modal?.addEventListener(
        'click',
        event => {
            if (event.target === modal) {
                closeGalleryModal()
            }
        }
    )

    document.getElementById('galleryPrevious')?.addEventListener(
        'click', () => navigateGalleryPhoto(-1)
    )
    document.getElementById('galleryNext')?.addEventListener(
        'click', () => navigateGalleryPhoto(1)
    )

    let touchStart = null
    modal?.addEventListener('touchstart', event => {
        const touch = event.touches[0]
        touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null
    }, { passive: true })
    modal?.addEventListener('touchend', event => {
        if (!touchStart) return
        const touch = event.changedTouches[0]
        if (!touch) return
        const dx = touch.clientX - touchStart.x
        const dy = touch.clientY - touchStart.y
        touchStart = null
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            navigateGalleryPhoto(dx < 0 ? 1 : -1)
        }
    }, { passive: true })

    document.addEventListener(
        'keydown',
        event => {
            if (!modal?.classList.contains('is-open')) return
            if (event.key === 'Escape') {
                closeGalleryModal()
            } else if (event.key === 'ArrowLeft') {
                navigateGalleryPhoto(-1)
            } else if (event.key === 'ArrowRight') {
                navigateGalleryPhoto(1)
            }
        }
    )
}
