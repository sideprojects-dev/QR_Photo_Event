import assert from 'node:assert/strict'
import test from 'node:test'
import { state } from '../static/js/state.js?v=8'

let fixtureId = 0

function photo(number) {
    return {
        id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
        content_type: 'image/jpeg'
    }
}

function galleryPage(items, { limit = 30, offset = 0, hasMore = false } = {}) {
    return {
        items,
        pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null }
    }
}

function jsonResponse(data) {
    return { ok: true, json: async () => data }
}

function element() {
    return {
        children: [], style: {}, hidden: false, disabled: false,
        classList: { add() {}, remove() {} },
        appendChild(child) { this.children.push(child) },
        addEventListener() {},
        setAttribute() {},
        set innerHTML(_) { this.children = [] }
    }
}

async function galleryFixture(t, pages) {
    const original = {
        window: globalThis.window,
        document: globalThis.document,
        fetch: globalThis.fetch,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        info: console.info,
        galleryPageSize: state.galleryPageSize
    }
    t.after(() => {
        globalThis.window = original.window
        globalThis.document = original.document
        globalThis.fetch = original.fetch
        globalThis.requestAnimationFrame = original.requestAnimationFrame
        console.info = original.info
        state.galleryPageSize = original.galleryPageSize
    })

    const images = []
    const frames = []
    const logs = []
    const elements = Object.fromEntries([
        'galleryGrid', 'galleryEmpty', 'galleryMessage', 'btnLoadMore', 'btnRefreshGallery'
    ].map(id => [id, element()]))
    elements.btnRefreshGallery.hidden = true
    globalThis.window = {
        EVENT_SLUG: 'example', EVENT_ACCESS: 'private-code',
        location: { search: '?access=private-code&perf=1' }
    }
    globalThis.document = {
        getElementById: id => elements[id],
        createElement: name => {
            const created = element()
            if (name === 'img') images.push(created)
            return created
        }
    }
    globalThis.requestAnimationFrame = callback => frames.push(callback)
    globalThis.fetch = async () => jsonResponse(galleryPage(pages.shift().map(photo)))
    console.info = (label, value) => {
        if (label === 'qr_photo_perf') logs.push(JSON.parse(value))
    }

    const { loadGallery, loadMoreGallery, refreshGallery, setGalleryRecovery } =
        await import(`../static/js/gallery.js?v=12&fixture=${++fixtureId}`)
    const firstThumbnailEvents = () => logs.filter(event => event.operation === 'gallery_first_thumbnail')
    return { loadGallery, loadMoreGallery, refreshGallery, setGalleryRecovery,
        images, frames, logs, elements, firstThumbnailEvents }
}

test('first thumbnail is recorded once after its animation frame', async t => {
    const page = await galleryFixture(t, [[1, 2]])
    await page.loadGallery(true)
    assert.equal(page.elements.galleryGrid.children.length, 2)
    page.images[0].onload()
    page.images[1].onload()
    assert.equal(page.frames.length, 1)
    assert.equal(page.firstThumbnailEvents().length, 0)
    page.frames.shift()()
    page.images[1].onload()
    assert.equal(page.firstThumbnailEvents().length, 1)
    assert.ok(page.firstThumbnailEvents()[0].elapsed_ms >= 0)
    assert.ok(!JSON.stringify(page.logs).includes('private-code'))
})

test('old thumbnail onload after reset cannot record the new gallery', async t => {
    const page = await galleryFixture(t, [[1], [2]])
    await page.loadGallery(true)
    const oldImage = page.images[0]
    await page.loadGallery(true)
    assert.equal(page.elements.galleryGrid.children.length, 1)
    oldImage.onload()
    assert.equal(page.frames.length, 0)
    assert.equal(page.firstThumbnailEvents().length, 0)
    page.images[1].onload()
    page.frames.shift()()
    assert.equal(page.firstThumbnailEvents().length, 1)
})

test('old animation frame after reset cannot mark or measure the new gallery', async t => {
    const page = await galleryFixture(t, [[1], [2]])
    await page.loadGallery(true)
    page.images[0].onload()
    assert.equal(page.frames.length, 1)
    await page.loadGallery(true)
    page.frames.shift()()
    assert.equal(page.firstThumbnailEvents().length, 0)
    page.images[1].onload()
    page.images[1].onload()
    assert.equal(page.frames.length, 1)
    page.frames.shift()()
    assert.equal(page.firstThumbnailEvents().length, 1)
})

test('refresh behind initial loading or pagination runs once and discards stale results', async t => {
    for (const [label, paging, fail, invalid] of [
        ['while initial loading', false, false],
        ['while paginating', true, false],
        ['when the active request fails', true, true],
        ['when an invalid page is superseded', true, false, true]
    ]) {
        await t.test(label, async t => {
            const page = await galleryFixture(t, [])
            state.galleryPageSize = 1
            const network = []
            globalThis.fetch = url => new Promise(resolve => network.push({ url, resolve }))
            const response = (id, offset = 0, hasMore = false) =>
                jsonResponse(galleryPage([photo(id)], { limit: 1, offset, hasMore }))

            if (paging) {
                const initial = page.loadGallery(true)
                network[0].resolve(response(1, 0, true))
                await initial
            }
            const active = paging ? page.loadMoreGallery() : page.loadGallery(true)
            const current = network.at(-1)
            const offset = url => new URLSearchParams(url.split('?')[1]).get('offset')
            assert.equal(offset(current.url), paging ? '1' : '0')
            const refreshes = [page.refreshGallery(), page.refreshGallery(), page.refreshGallery()]
            assert.equal(network.at(-1), current)
            assert.match(page.elements.galleryMessage.textContent, /după solicitarea în curs/)
            current.resolve(fail
                ? { ok: false, json: async () => ({}) }
                : invalid ? jsonResponse({ items: null }) : response(2, paging ? 1 : 0))

            await new Promise(resolve => setImmediate(resolve))
            assert.equal(network.length, paging ? 3 : 2)
            assert.equal(offset(network.at(-1).url), '0')
            assert.equal(page.elements.galleryGrid.children.length, paging ? 1 : 0)
            assert.equal(page.elements.galleryEmpty.style.display, 'none')
            network.at(-1).resolve(response(3))
            await Promise.all([active, ...refreshes])
            assert.equal(page.elements.galleryGrid.children.length, 1)
            assert.equal(page.images.length, paging ? 2 : 1)
            assert.match(page.elements.galleryMessage.textContent, /a fost actualizată/)
        })
    }
})

test('failed refresh keeps the last gallery and reports that it may be stale', async t => {
    const page = await galleryFixture(t, [[1]])
    await page.loadGallery(true)
    globalThis.fetch = async () => { throw new Error('Connection interrupted') }
    await page.refreshGallery()
    assert.equal(page.elements.galleryGrid.children.length, 1)
    assert.match(page.elements.galleryMessage.textContent, /Lista poate fi veche/)
})

test('a 200 response missing items cannot confirm refresh during upload recovery', async t => {
    const page = await galleryFixture(t, [[1]])
    await page.loadGallery(true)
    const previousTile = page.elements.galleryGrid.children[0]
    const unconfirmed = new File(['photo'], 'photo.jpg')
    page.setGalleryRecovery(unconfirmed, true)
    try {
        globalThis.fetch = async () => ({
            ok: true,
            json: async () => ({
                pagination: { limit: 30, offset: 0, has_more: false, next_offset: null }
            })
        })
        await page.refreshGallery()
        assert.equal(page.elements.galleryGrid.children[0], previousTile)
        assert.match(page.elements.galleryMessage.textContent, /Lista poate fi veche/)
        assert.equal(page.elements.btnRefreshGallery.hidden, false)

        page.setGalleryRecovery(unconfirmed, false)
        assert.equal(page.elements.btnRefreshGallery.hidden, false)
        page.setGalleryRecovery(unconfirmed, true)
        globalThis.fetch = async () => jsonResponse(galleryPage([photo(2)]))
        await page.refreshGallery()
        assert.notEqual(page.elements.galleryGrid.children[0], previousTile)
        assert.equal(page.elements.galleryMessage.textContent, 'Galeria a fost actualizată.')
        assert.equal(page.elements.btnRefreshGallery.hidden, false)
    } finally {
        page.setGalleryRecovery(unconfirmed, false)
    }
    assert.equal(page.elements.btnRefreshGallery.hidden, true)
})

test('malformed gallery pages keep the last valid list and offer retry without looping', async t => {
    const valid = galleryPage([])
    const cases = [
        ['null items', { ...valid, items: null }],
        ['object items', { ...valid, items: {} }],
        ['invalid media id', galleryPage([{ ...photo(1), id: '/' }])],
        ['invalid media content type', galleryPage([{ ...photo(1), content_type: 1 }])],
        ['missing pagination', { items: [] }],
        ['nonboolean has_more', { ...valid, pagination: { ...valid.pagination, has_more: 'false' } }],
        ['mismatched offset', galleryPage([], { offset: 1 })],
        ['mismatched limit', galleryPage([], { limit: 29 })],
        ['unexpected next_offset on last page', { ...valid, pagination: { ...valid.pagination, next_offset: 30 } }],
        ['nonadvancing next_offset', {
            ...galleryPage(Array.from({ length: 30 }, (_, index) => photo(index + 1)), { hasMore: true }),
            pagination: { ...valid.pagination, has_more: true, next_offset: 0 }
        }],
        ['empty page claims more items', galleryPage([], { hasMore: true })],
        ['invalid JSON']
    ]
    for (const [label, invalid] of cases) {
        await t.test(label, async t => {
            const page = await galleryFixture(t, [[1]])
            await page.loadGallery(true)
            const previousTile = page.elements.galleryGrid.children[0]
            const previousOffset = state.galleryOffset
            let requests = 0
            globalThis.fetch = async () => {
                requests++
                if (requests > 1) return jsonResponse(valid)
                return invalid === undefined
                    ? { ok: true, json: async () => JSON.parse('{') }
                    : jsonResponse(invalid)
            }

            await page.refreshGallery()
            assert.equal(page.elements.galleryGrid.children[0], previousTile)
            assert.equal(state.galleryOffset, previousOffset)
            assert.match(page.elements.galleryMessage.textContent, /Lista poate fi veche/)
            assert.equal(page.elements.btnRefreshGallery.hidden, false)
            assert.equal(page.logs.filter(event => event.operation === 'gallery_list_request').at(-1).outcome, 'error')
            assert.equal(requests, 1)

            await page.refreshGallery()
            assert.equal(requests, 2)
            assert.equal(page.elements.galleryGrid.children.length, 0)
            assert.equal(page.elements.galleryEmpty.style.display, 'block')
            assert.equal(page.elements.galleryMessage.textContent, 'Galeria a fost actualizată.')
            assert.equal(page.elements.btnRefreshGallery.hidden, true)
        })
    }
})

test('invalid pagination preserves items and offset until a successful manual retry', async t => {
    const page = await galleryFixture(t, [])
    state.galleryPageSize = 1
    const responses = [
        galleryPage([photo(1)], { limit: 1, hasMore: true }),
        { items: null },
        galleryPage([photo(2)], { limit: 1, hasMore: true }),
        galleryPage([photo(3)], { limit: 1, offset: 1 })
    ]
    const offsets = []
    globalThis.fetch = async url => {
        offsets.push(new URLSearchParams(url.split('?')[1]).get('offset'))
        return jsonResponse(responses.shift())
    }
    await page.loadGallery(true)
    const originalTile = page.elements.galleryGrid.children[0]
    await page.loadMoreGallery()
    assert.equal(state.galleryOffset, 1)
    assert.equal(state.galleryHasMore, true)
    assert.equal(page.elements.galleryGrid.children[0], originalTile)
    assert.equal(page.elements.btnRefreshGallery.hidden, false)
    assert.match(page.elements.galleryMessage.textContent, /Lista poate fi veche/)
    assert.deepEqual(offsets, ['0', '1'])

    await page.refreshGallery()
    await page.loadMoreGallery()
    assert.deepEqual(offsets, ['0', '1', '0', '1'])
    assert.equal(page.elements.galleryGrid.children.length, 2)
    assert.equal(state.galleryOffset, 2)
    assert.equal(state.galleryHasMore, false)
    assert.equal(page.elements.btnRefreshGallery.hidden, true)
})
