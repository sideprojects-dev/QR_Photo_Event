import unittest
from unittest.mock import patch

from fastapi import FastAPI, File, Header, UploadFile
from fastapi.testclient import TestClient
from starlette.datastructures import FormData, Headers, QueryParams


class RequestParameterTests(unittest.TestCase):
    def test_extra_parameters_do_not_trigger_repeated_full_scans(self):
        app = FastAPI()

        @app.post("/upload")
        def upload(
            access: str,
            x_admin_password: str = Header(...),
            file: UploadFile = File(...),
        ):
            return [access, x_admin_password == "test-only", file.filename, file.size]

        # Each getlist scans the entire collection. Count lookups instead of
        # timing requests or sending a large payload (CVE-2026-155328).
        extras = {f"unused-{i}": str(i) for i in range(8)}
        lookups = {}
        for collection in (QueryParams, Headers, FormData):
            lookups[collection] = self.enterContext(
                patch.object(collection, "getlist", autospec=True, side_effect=collection.getlist)
            )

        with TestClient(app) as client:
            response = client.post(
                "/upload",
                params={**extras, "access": "guest"},
                headers={**extras, "x-admin-password": "test-only"},
                data=extras,
                files={"file": ("sample.jpg", b"sample", "image/jpeg")},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), ["guest", True, "sample.jpg", 6])
        for collection, lookup in lookups.items():
            with self.subTest(collection=collection.__name__):
                scanned = [call.args[1] for call in lookup.call_args_list if call.args[1] in extras]
                self.assertEqual(scanned, [])
