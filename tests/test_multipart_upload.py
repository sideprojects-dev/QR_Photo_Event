import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import media
from upload_limits import UploadAdmissionMiddleware, UploadBodyLimitMiddleware


CONTENT_TYPE = "multipart/form-data; boundary=photo"
PART = (
    b'--photo\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\n'
    b"Content-Type: video/mp4\r\n"
)
VIDEO = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isom"
END = b"\r\n--photo--\r\n"


class MultipartUploadTests(unittest.TestCase):
    def setUp(self):
        # Use a fresh admission budget so these requests don't affect other tests.
        app = FastAPI()
        app.include_router(media.router)
        app.add_middleware(UploadBodyLimitMiddleware, max_body_size=8192)
        app.add_middleware(UploadAdmissionMiddleware)
        self.client = self.enterContext(TestClient(app))
        self.db = self.enterContext(patch.object(media, "get_supabase"))
        self.drive = self.enterContext(patch.object(media, "get_drive_service"))

    def post(self, content, content_type=CONTENT_TYPE):
        return self.client.post(
            "/upload/demo", content=content, headers={"Content-Type": content_type}
        )

    def test_part_header_limits_are_enforced_before_storage(self):
        for headers in (b"X-Test: a\r\n" * 9, b"X-Test: " + b"a" * 4300 + b"\r\n"):
            with self.subTest(length=len(headers)):
                response = self.post(PART + headers + b"\r\n" + VIDEO + END)
                self.assertEqual(response.status_code, 400)
                self.db.assert_not_called()
                self.drive.assert_not_called()

    def test_missing_boundary_and_unfinished_file_are_rejected(self):
        response = self.post(PART + b"\r\n" + VIDEO + END, "multipart/form-data")
        self.assertEqual(response.status_code, 400)
        response = self.post(PART + b"\r\n" + VIDEO)
        self.assertEqual(response.status_code, 422)
        self.db.assert_not_called()
        self.drive.assert_not_called()

    def test_body_limit_while_parsing_a_chunked_upload(self):
        def chunks():
            yield PART + b"\r\n" + VIDEO
            yield b"x" * 8192 + END

        response = self.post(chunks())
        self.assertNotIn("content-length", response.request.headers)
        # FastAPI translates exceptions raised while reading the form into 400.
        self.assertEqual(response.status_code, 400)
        self.db.assert_not_called()
        self.drive.assert_not_called()

    def test_outer_charset_is_ignored_and_boundary_like_bytes_are_preserved(self):
        filename = "grădină.mp4"
        payload = VIDEO + b"\r\n--photX\r\n--photY"
        form = (
            b'--photo\r\nContent-Disposition: form-data; name="note"\r\n\r\nok\r\n'
            + PART.replace(b"clip.mp4", filename.encode())
            + b"\r\n" + payload + b"\r\n--photo-- \t\r\n"
        )
        received = []

        def save_original(*, file, **kwargs):
            received.append((file.filename, file.file.read()))
            return "original"

        with (
            patch.object(media, "get_event_by_slug", return_value={"id": 7, "folder_id": "folder"}),
            patch.object(media, "has_event_access", return_value=True),
            patch.object(media, "upload_file_to_drive", side_effect=save_original),
            patch.object(media, "save_media_record", return_value={"id": 1}),
        ):
            response = self.post(form, CONTENT_TYPE + "; charset=iso-8859-1")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(received, [(filename, payload)])
        self.drive.return_value.files.return_value.delete.assert_not_called()
