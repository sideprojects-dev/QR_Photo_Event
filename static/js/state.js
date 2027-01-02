export const state = {
    stream: null,
    facingMode: 'environment',
    mediaRecorder: null,
    recordedChunks: [],
    capturedFile: null,
    photoCapture: null,
    videoStarting: false,
    selectedPhotos: [],
    unconfirmedUploads: new Set(),
    isRecording: false,
    selectedCameraId: null,
    availableCameras: [],
    galleryOffset: 0,
    galleryHasMore: false,
    galleryLoading: false,
    galleryPageSize: 30
}
