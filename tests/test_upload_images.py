import io
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import Mock, patch

from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.testclient import TestClient
from PIL import Image
from starlette.datastructures import Headers

from main import app
from routers import media
from guest_access import event_token
from perf_monitor import PerfTrace


TEST_ENV = {
    "ADMIN_PASSWORD": "example-password-123",
    "SUPABASE_URL": "https://example.supabase.co",
    "SUPABASE_SERVICE_ROLE_KEY": "test-service-key",
    "FOLDER_ID": "test-drive-folder",
    "GOOGLE_DRIVE_TOKEN_JSON": '{"token":"test-token"}',
    "QR_ACCESS_SECRET": "test-secret-with-at-least-32-characters",
}
MEDIA_ID = "eaa7df25-8f72-4561-ae47-05bb65a18cb8"


class ImageUploadTests(unittest.TestCase):
    def upload(self, data: bytes, content_type: str):
        with (
            patch.dict(os.environ, TEST_ENV),
            patch.object(media, "get_supabase", return_value=object()),
            patch.object(
                media,
                "get_event_by_slug",
                return_value={"id": 1, "folder_id": "event-folder"},
            ),
            patch.object(media, "get_drive_service") as drive_service,
            TestClient(app) as client,
        ):
            response = client.post(
                f"/upload/test-event?access={event_token(1)}",
                files={"file": ("photo.jpg", data, content_type)},
            )
            self.assertEqual(drive_service.call_count, 0)
            return response

    def test_invalid_jpeg_is_rejected_before_drive(self):
        response = self.upload(b"not an image", "image/jpeg")
        self.assertEqual(response.status_code, 400)

    def test_svg_is_rejected_before_drive(self):
        response = self.upload(b"<svg></svg>", "image/svg+xml")
        self.assertEqual(response.status_code, 400)

    def test_declared_mime_must_match_decoded_format(self):
        buffer = io.BytesIO()
        Image.new("RGB", (2, 2)).save(buffer, format="PNG")
        response = self.upload(buffer.getvalue(), "image/jpeg")
        self.assertEqual(response.status_code, 400)

    def test_multi_picture_mpo_declared_as_jpeg_is_rejected(self):
        with (
            io.BytesIO() as data,
            Image.new("RGB", (32, 24), "red") as first,
            Image.new("RGB", (32, 24), "blue") as second,
        ):
            first.save(data, format="MPO", save_all=True, append_images=[second])
            photo = data.getvalue()
            data.seek(0)
            with Image.open(data, formats=("JPEG",)) as image:
                self.assertEqual(image.format, "MPO")
                self.assertEqual(image.n_frames, 2)

        response = self.upload(photo, "image/jpeg")
        self.assertEqual(response.status_code, 400)

    def test_oversized_image_is_rejected_before_drive(self):
        with patch.object(media, "MAX_IMAGE_BYTES", 8):
            response = self.upload(b"123456789", "image/jpeg")
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.headers["X-Upload-Error"], "upload_bytes_limit")

    def test_valid_jpeg_reaches_storage(self):
        buffer = io.BytesIO()
        Image.new("RGB", (2, 2)).save(buffer, format="JPEG")

        with (
            patch.dict(os.environ, TEST_ENV),
            patch.object(media, "get_supabase", return_value=object()),
            patch.object(
                media,
                "get_event_by_slug",
                return_value={"id": 1, "folder_id": "event-folder"},
            ),
            patch.object(media, "get_drive_service", return_value=object()),
            patch.object(media, "upload_file_to_drive", return_value="original") as upload_original,
            patch.object(media, "get_or_create_child_folder", return_value="variants-folder"),
            patch.object(media, "upload_bytes_to_drive", return_value="variant"),
            patch.object(media, "save_media_record", return_value={
                "id": MEDIA_ID,
                "drive_file_id": "private-original-id",
                "content_type": "image/jpeg",
            }),
            TestClient(app) as client,
        ):
            response = client.post(
                f"/upload/test-event?access={event_token(1)}",
                files={"file": ("photo.jpg", buffer.getvalue(), "image/jpeg")},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["media"], {
            "id": MEDIA_ID,
            "content_type": "image/jpeg",
        })
        upload_original.assert_called_once()


class ImageVariantTests(unittest.TestCase):
    def setUp(self):
        test_app = FastAPI()
        test_app.include_router(media.router)
        self.client = self.enterContext(TestClient(test_app))
        self.enterContext(patch.dict(os.environ, TEST_ENV))
        self.enterContext(patch.object(media, "get_supabase", return_value=object()))
        self.enterContext(patch.object(media, "get_event_by_slug", return_value={"id": 7, "folder_id": "event"}))
        self.drive = self.enterContext(patch.object(media, "get_drive_service"))
        self.save = self.enterContext(patch.object(media, "save_media_record", return_value={"id": MEDIA_ID}))
        self.url = f"/upload/demo?access={event_token(7)}"

    @staticmethod
    def make_photo(fmt, size, mode="RGB", orientation=None):
        # Two distinct halves also reveal a rotation in the wrong direction.
        with Image.new(mode, size, "blue") as photo:
            photo.paste("red", (0, 0, size[0] // 2, size[1]))
            if mode == "RGBA":
                photo.putalpha(100)
            options = {}
            if orientation:
                exif = Image.Exif()
                exif[274] = orientation
                options["exif"] = exif
            buffer = io.BytesIO()
            photo.save(buffer, format=fmt, **options)
            return buffer.getvalue()

    def check_variant(self, data, size, orientation, quality):
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.mode, "RGB")
            self.assertEqual(image.size, size)
            self.assertEqual(image.getexif().get(274, 1), 1)
            reference = io.BytesIO()
            with Image.new("RGB", (8, 8)) as sample:
                sample.save(reference, format="JPEG", quality=quality)
            with Image.open(reference) as expected:
                self.assertEqual(image.quantization, expected.quantization)

            width, height = image.size
            red, blue = (width // 4, height // 2), (3 * width // 4, height // 2)
            if orientation in (6, 8):
                red, blue = (width // 2, height // 4), (width // 2, 3 * height // 4)
            if orientation == 8:
                red, blue = blue, red
            self.assertGreater(image.getpixel(red)[0], 220)
            self.assertGreater(image.getpixel(blue)[2], 220)

    def test_original_bytes_and_both_jpeg_variants(self):
        cases = [
            ("JPEG", (3072, 2048), "RGB", None, (600, 400), (1600, 1067)),
            ("JPEG", (1800, 1200), "RGB", 6, (400, 600), (1067, 1600)),
            ("PNG", (1200, 800), "RGB", 8, (400, 600), (800, 1200)),
            ("PNG", (2000, 1000), "RGBA", None, (600, 300), (1600, 800)),
            ("WEBP", (900, 1800), "RGB", None, (300, 600), (800, 1600)),
        ]
        for fmt, size, mode, orientation, thumb_size, preview_size in cases:
            with self.subTest(fmt=fmt, mode=mode, orientation=orientation):
                original = self.make_photo(fmt, size, mode, orientation)
                uploaded = []

                def upload_original(*, file, **kwargs):
                    uploaded.append(file.file.read())
                    return "original"

                with (
                    patch.object(media, "upload_file_to_drive", side_effect=upload_original),
                    patch.object(media, "get_or_create_child_folder", side_effect=["thumbs", "previews"]),
                    patch.object(media, "upload_bytes_to_drive", side_effect=["thumb", "preview"]) as variants,
                ):
                    response = self.client.post(
                        self.url, files={"file": ("photo", original, f"image/{fmt.lower()}")}
                    )

                self.assertEqual(response.status_code, 200)
                self.assertEqual(uploaded, [original])
                self.assertEqual(variants.call_count, 2)
                thumbnail, preview = variants.call_args_list
                self.assertEqual(thumbnail.kwargs["folder_id"], "thumbs")
                self.assertEqual(preview.kwargs["folder_id"], "previews")
                self.check_variant(thumbnail.kwargs["data"], thumb_size, orientation, 82)
                self.check_variant(preview.kwargs["data"], preview_size, orientation, 90)
                self.assertEqual(self.save.call_args.kwargs["thumbnail_drive_file_id"], "thumb")
                self.assertEqual(self.save.call_args.kwargs["preview_drive_file_id"], "preview")
                self.drive.return_value.files.return_value.delete.assert_not_called()

    def test_empty_corrupt_and_truncated_files_stop_before_storage(self):
        for fmt in ("JPEG", "PNG", "WEBP"):
            photo = self.make_photo(fmt, (128, 96))
            for content in (b"", b"invalid image", photo[:len(photo) // 2]):
                with self.subTest(fmt=fmt, length=len(content)):
                    response = self.client.post(
                        self.url, files={"file": ("photo", content, f"image/{fmt.lower()}")}
                    )
                    self.assertEqual(response.status_code, 400)
                    self.assertNotIn("success", response.json())
                    self.drive.assert_not_called()
                    self.save.assert_not_called()

    def test_pillow_pixel_warning_and_error_are_rejected_before_storage(self):
        photo = self.make_photo("PNG", (20, 20))
        for pillow_limit in (300, 150):  # Warning, then error at more than twice the limit.
            with self.subTest(pillow_limit=pillow_limit), patch.object(Image, "MAX_IMAGE_PIXELS", pillow_limit):
                response = self.client.post(
                    self.url, files={"file": ("photo.png", photo, "image/png")}
                )
                self.assertEqual(response.status_code, 400)
        self.drive.assert_not_called()
        self.save.assert_not_called()

    def test_all_formats_accept_at_limit_and_reject_above_before_load(self):
        for fmt in ("JPEG", "PNG", "WEBP"):
            for width, status in ((19, 200), (20, 200), (21, 413)):
                with self.subTest(fmt=fmt, width=width):
                    image_bytes = self.make_photo(fmt, (width, 20))
                    with (
                        patch.dict(media.MAX_IMAGE_PIXELS, {fmt: 400}),
                        patch.object(media, "upload_file_to_drive", return_value="original") as original,
                        patch.object(media, "upload_bytes_to_drive", return_value="variant"),
                        patch.object(media, "get_or_create_child_folder", return_value="variants"),
                        patch.object(Image, "open", wraps=Image.open) as open_image,
                        patch.object(media, "_encode_image_variant", wraps=media._encode_image_variant) as encode,
                    ):
                        response = self.client.post(
                            self.url, files={"file": ("photo", image_bytes, f"image/{fmt.lower()}")}
                        )
                    self.assertEqual(response.status_code, status)
                    if status == 413:
                        self.assertEqual(response.headers["X-Upload-Error"], "image_resolution_limit")
                    self.assertEqual(original.call_count, int(status == 200))
                    self.assertEqual(encode.call_count, 2 if status == 200 else 0)
                    # The WebP canvas must be checked before invoking the native decoder.
                    self.assertEqual(open_image.call_count, int(fmt != "WEBP" or status == 200))

    def test_high_resolution_small_png_is_rejected_before_decoding(self):
        photo = self.make_photo("PNG", (5001, 5000), mode="1")
        self.assertLess(len(photo), 256 * 1024)
        with patch("PIL.PngImagePlugin.PngImageFile.load") as decode:
            response = self.client.post(self.url, files={"file": ("photo.png", photo, "image/png")})
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.headers["X-Upload-Error"], "image_resolution_limit")
        decode.assert_not_called()
        self.drive.assert_not_called()

    def test_jpeg_decode_budget_accounts_for_chroma_sampling_and_draft(self):
        for sampling, expected in ((2, 200), (0, 413)):
            with self.subTest(sampling=sampling):
                # The two encodings have identical dimensions. 4:4:4 uses
                # about twice the coefficient storage of 4:2:0.
                with Image.new("RGB", (192, 128)) as image, io.BytesIO() as data:
                    image.save(data, format="JPEG", progressive=True, subsampling=sampling)
                    photo = data.getvalue()
                with (
                    patch.object(media, "MAX_JPEG_DECODE_BYTES", 180_000),
                    patch.object(media, "upload_file_to_drive", return_value="original") as original,
                    patch.object(media, "get_or_create_child_folder", return_value="variants"),
                    patch.object(media, "upload_bytes_to_drive", return_value="variant"),
                ):
                    response = self.client.post(
                        self.url, files={"file": ("photo.jpg", photo, "image/jpeg")}
                    )
                self.assertEqual(response.status_code, expected)
                if expected == 413:
                    self.assertEqual(response.headers["X-Upload-Error"], "jpeg_processing_limit")
                self.assertEqual(original.call_count, int(expected == 200))

    def test_each_variant_generation_can_fail_without_losing_the_original(self):
        photo = self.make_photo("JPEG", (40, 30))
        for failed_quality in (media.THUMBNAIL_JPEG_QUALITY, media.PREVIEW_JPEG_QUALITY):
            with self.subTest(failed_quality=failed_quality):
                source_image = []

                def encode(image, size, quality, box):
                    source_image.append(image)
                    if quality == failed_quality:
                        raise RuntimeError("Simulated encoding failure")
                    return b"variant"

                def store_original(**kwargs):
                    self.assertEqual(kwargs["file"].file.read(), photo)
                    with self.assertRaises(ValueError):
                        source_image[0].getpixel((0, 0))
                    return "original"

                with (
                    patch.object(media, "_encode_image_variant", side_effect=encode),
                    patch.object(media, "upload_file_to_drive", side_effect=store_original) as original,
                    patch.object(media, "get_or_create_child_folder", return_value="variants"),
                    patch.object(media, "upload_bytes_to_drive", return_value="variant") as upload,
                    self.assertLogs("routers.media", "WARNING"),
                ):
                    response = self.client.post(self.url, files={"file": ("photo", photo, "image/jpeg")})

                self.assertEqual(response.status_code, 200)
                original.assert_called_once()
                upload.assert_called_once()
                self.assertIs(source_image[0], source_image[1])
                ids = self.save.call_args.kwargs
                self.assertEqual(ids["thumbnail_drive_file_id"],
                                 None if failed_quality == media.THUMBNAIL_JPEG_QUALITY else "variant")
                self.assertEqual(ids["preview_drive_file_id"],
                                 None if failed_quality == media.PREVIEW_JPEG_QUALITY else "variant")
                self.drive.return_value.files.return_value.delete.assert_not_called()

    def test_decode_exception_closes_image_rewinds_source_and_releases_slot(self):
        photo = self.make_photo("PNG", (40, 30))
        image = Mock(size=(40, 30))
        image.load.side_effect = OSError("Decode failed")
        with io.BytesIO(photo) as source:
            upload = UploadFile(source, headers=Headers({"content-type": "image/png"}))

            def open_image_for_decode(reader, **kwargs):
                reader.read(10)
                return image

            with patch.object(Image, "open", side_effect=open_image_for_decode) as open_image:
                with self.assertRaises(HTTPException) as error:
                    media._process_uploaded_image(upload, len(photo), PerfTrace("test"))
            self.assertEqual(error.exception.status_code, 400)
            image.close.assert_called_once()
            self.assertEqual(open_image.call_count, 1)
            self.assertEqual(source.tell(), 0)

            thumbnail, preview = media._process_uploaded_image(upload, len(photo), PerfTrace("test"))
            self.assertTrue(thumbnail)
            self.assertTrue(preview)
            self.assertEqual(source.read(), photo)

    def test_busy_slot_rejects_other_photos_and_does_not_block_video_or_drive(self):
        photo = self.make_photo("JPEG", (40, 30))
        video = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isomiso2"
        preparing, allow_decode, uploading, allow_drive = (Event() for _ in range(4))
        prepare_image = media._prepare_uploaded_image

        def prepare(file, *args):
            if file.filename == "first.jpg":
                preparing.set()
                self.assertTrue(allow_decode.wait(timeout=5))
            return prepare_image(file, *args)

        def store_original(*, file, **kwargs):
            if file.filename == "first.jpg":
                uploading.set()
                self.assertTrue(allow_drive.wait(timeout=5))
            return "original"

        with (
            patch.object(media, "_prepare_uploaded_image", side_effect=prepare) as prepare_call,
            patch.object(media, "upload_file_to_drive", side_effect=store_original),
            patch.object(media, "get_or_create_child_folder", return_value="variants"),
            patch.object(media, "upload_bytes_to_drive", return_value="variant"),
            ThreadPoolExecutor(max_workers=1) as pool,
        ):
            first = pool.submit(self.client.post, self.url, files={"file": ("first.jpg", photo, "image/jpeg")})
            try:
                self.assertTrue(preparing.wait(timeout=5))
                busy = self.client.post(self.url, files={"file": ("second.jpg", photo, "image/jpeg")})
                self.assertEqual(busy.status_code, 429)
                self.assertEqual(busy.headers["Retry-After"], "2")
                self.assertEqual(prepare_call.call_count, 1)
                self.assertEqual(
                    self.client.post(self.url, files={"file": ("video.mp4", video, "video/mp4")}).status_code,
                    200,
                )
                allow_decode.set()
                self.assertTrue(uploading.wait(timeout=5))
                self.assertEqual(
                    self.client.post(self.url, files={"file": ("second.jpg", photo, "image/jpeg")}).status_code,
                    200,
                )
            finally:
                allow_decode.set()
                allow_drive.set()
            self.assertEqual(first.result(timeout=5).status_code, 200)


if __name__ == "__main__":
    unittest.main()
