import io
import os
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from main import app
from routers import media
from guest_access import event_token


TEST_ENV = {
    "ADMIN_PASSWORD": "example-password-123",
    "SUPABASE_URL": "https://example.supabase.co",
    "SUPABASE_SERVICE_ROLE_KEY": "test-service-key",
    "FOLDER_ID": "test-drive-folder",
    "GOOGLE_DRIVE_TOKEN_JSON": '{"token":"test-token"}',
    "QR_ACCESS_SECRET": "test-secret-with-at-least-32-characters",
}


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

    def test_oversized_image_is_rejected_before_drive(self):
        with patch.object(media, "MAX_IMAGE_BYTES", 8):
            response = self.upload(b"123456789", "image/jpeg")
        self.assertEqual(response.status_code, 413)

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
                "id": 1,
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
            "id": 1,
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
        self.save = self.enterContext(patch.object(media, "save_media_record", return_value={"id": 1}))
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
            ("PNG", (48, 64), "RGBA", None, (48, 64), (48, 64)),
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

    def test_pillow_pixel_warning_is_rejected_before_storage(self):
        photo = self.make_photo("PNG", (20, 20))
        with patch.object(Image, "MAX_IMAGE_PIXELS", 300):
            response = self.client.post(self.url, files={"file": ("photo.png", photo, "image/png")})
        self.assertEqual(response.status_code, 400)
        self.drive.assert_not_called()
        self.save.assert_not_called()


if __name__ == "__main__":
    unittest.main()
