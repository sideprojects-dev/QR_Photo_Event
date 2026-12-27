import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from httpx import ReadTimeout
from postgrest.exceptions import APIError

import deps
from main import app
from routers import events, locations
from guest_access import event_token, location_token


TEST_ENV = {
    "ADMIN_PASSWORD": "example-password-123",
    "SUPABASE_URL": "https://example.supabase.co",
    "SUPABASE_SERVICE_ROLE_KEY": "test-service-key",
    "FOLDER_ID": "test-drive-folder",
    "GOOGLE_DRIVE_TOKEN_JSON": '{"token":"test-token"}',
    "QR_ACCESS_SECRET": "test-secret-with-at-least-32-characters",
}
ADMIN = {"x-admin-password": TEST_ENV["ADMIN_PASSWORD"]}
CREATED_EVENT = {"id": 2, "slug": "event-b", "location_id": 9, "folder_id": "new-folder"}


class AtomicActivationTests(unittest.TestCase):
    def request_activation(self, outcome="activated", location="venue", error=None):
        db = Mock()
        db.rpc.return_value.execute.return_value = SimpleNamespace(data={"result": outcome})
        db.rpc.return_value.execute.side_effect = error
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(events, "get_supabase", return_value=db),
              TestClient(app) as client):
            response = client.post(
                f"/api/events/event-a/activate?location_slug={location}", headers=ADMIN
            )
        return response, db

    def test_activation_with_or_without_previous_active_event_uses_one_rpc(self):
        for outcome in ("activated", "already_active"):
            with self.subTest(outcome=outcome):
                response, db = self.request_activation(outcome)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {"success": True, "slug": "event-a"})
                db.rpc.assert_called_once_with("activate_event_atomic", {
                    "p_event_slug": "event-a", "p_location_slug": "venue"
                })
                db.table.assert_not_called()

    def test_missing_event_location_or_wrong_location_is_rejected(self):
        for outcome, status in (("event_not_found", 404),
                                ("location_not_found", 404),
                                ("location_mismatch", 404),
                                ("event_unbound", 400)):
            with self.subTest(outcome=outcome):
                response, _ = self.request_activation(outcome)
                self.assertEqual(response.status_code, status)

    def test_database_failure_and_invalid_result_never_report_success(self):
        response, _ = self.request_activation(error=RuntimeError("private database detail"))
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("private database detail", response.text)
        response, _ = self.request_activation(outcome="unexpected")
        self.assertEqual(response.status_code, 503)

    def test_admin_authentication_is_required_before_rpc(self):
        db = Mock()
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(events, "get_supabase", return_value=db),
              TestClient(app) as client):
            response = client.post("/api/events/event-a/activate?location_slug=venue")
        self.assertEqual(response.status_code, 401)
        db.rpc.assert_not_called()

    def create_event(
        self, *, insert_rows=(CREATED_EVENT,), insert_error=None, folder_rows=(),
        lookup_error=None, activation_error=None, existing=(), drive_folder="new-folder",
        drive_error=None,
    ):
        db = Mock()
        location_table = Mock()
        event_table = Mock()
        db.table.side_effect = lambda name: (
            location_table if name == "locations" else event_table
        )
        location_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = (
            SimpleNamespace(data=[{"id": 9, "folder_id": "location-folder"}])
        )
        slug_query = Mock()
        slug_query.eq.return_value.execute.return_value = SimpleNamespace(data=list(existing))
        folder_query = Mock()
        folder_lookup = folder_query.eq.return_value.limit.return_value.execute
        folder_lookup.return_value = SimpleNamespace(data=list(folder_rows))
        folder_lookup.side_effect = lookup_error
        event_table.select.side_effect = [slug_query, folder_query]
        insert = event_table.insert.return_value.execute
        insert.return_value = SimpleNamespace(data=list(insert_rows))
        insert.side_effect = insert_error
        db.rpc.return_value.execute.return_value = SimpleNamespace(data={"result": "activated"})
        db.rpc.return_value.execute.side_effect = activation_error
        drive = Mock()
        create_folder = drive.files.return_value.create.return_value.execute
        create_folder.return_value = {"id": drive_folder}
        create_folder.side_effect = drive_error
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(events, "get_supabase", return_value=db),
              patch.object(events, "get_drive_service", return_value=drive),
              TestClient(app) as client):
            response = client.post(
                "/api/create-event?event_name=Event%20B&location_slug=venue",
                headers=ADMIN,
            )
        return response, event_table, db.rpc, drive.files.return_value, folder_query

    def test_confirmed_event_is_inserted_as_archived_then_activated_once(self):
        response, table, rpc, files, folder_query = self.create_event()
        self.assertEqual(response.status_code, 200)
        with patch.dict(os.environ, TEST_ENV):
            self.assertTrue(response.json()["url"].endswith(
                f"/event/event-b?access={event_token(2)}"
            ))
        self.assertEqual(response.json()["folder_id"], "new-folder")
        self.assertEqual(response.json()["location_id"], 9)
        self.assertEqual(table.insert.call_args.args[0]["status"], "archived")
        table.insert.return_value.execute.assert_called_once()
        table.update.assert_not_called()
        folder_query.eq.assert_not_called()
        files.delete.assert_not_called()
        rpc.assert_called_once_with("activate_event_atomic", {
            "p_event_slug": "event-b", "p_location_slug": "venue"
        })

    def test_new_event_remains_archived_if_activation_fails(self):
        response, table, rpc, files, folder_query = self.create_event(
            activation_error=ReadTimeout("private activation detail"),
        )
        self.assertEqual(response.status_code, 503)
        self.assertIn("Evenimentul a fost creat", response.json()["detail"])
        self.assertNotIn("private activation detail", response.text)
        self.assertEqual(table.insert.call_args.args[0]["status"], "archived")
        table.update.assert_not_called()
        rpc.return_value.execute.assert_called_once()
        folder_query.eq.assert_not_called()
        files.delete.assert_not_called()

    def test_definite_rejections_compensate_only_unreferenced_new_folder(self):
        for code, status in (("23505", 409), ("23503", 503)):
            with self.subTest(code=code):
                response, table, rpc, files, folder_query = self.create_event(
                    insert_error=APIError({"code": code, "message": "private row data"}),
                )
                self.assertEqual(response.status_code, status)
                self.assertNotIn("private row data", response.text)
                table.insert.return_value.execute.assert_called_once()
                folder_query.eq.assert_called_once_with("folder_id", "new-folder")
                files.delete.assert_called_once_with(fileId="new-folder")
                rpc.assert_not_called()

    def test_lost_insert_response_recovers_only_the_matching_event(self):
        response, table, rpc, files, folder_query = self.create_event(
            insert_error=ReadTimeout("response lost"), folder_rows=(CREATED_EVENT,),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["slug"], "event-b")
        table.insert.return_value.execute.assert_called_once()
        folder_query.eq.assert_called_once_with("folder_id", "new-folder")
        files.delete.assert_not_called()
        rpc.return_value.execute.assert_called_once()

    def test_unconfirmed_creation_preserves_folder_and_skips_activation(self):
        for error, lookup_error in ((ReadTimeout("commit pending"), None),
                                    (ReadTimeout("commit pending"), ReadTimeout("lookup failed")),
                                    (None, None)):
            with self.subTest(error=error, lookup_error=lookup_error):
                response, table, rpc, files, folder_query = self.create_event(
                    insert_rows=[], insert_error=error, lookup_error=lookup_error,
                )
                self.assertEqual(response.status_code, 503)
                self.assertIn("neclar", response.json()["detail"])
                self.assertNotIn("success", response.json())
                table.insert.return_value.execute.assert_called_once()
                folder_query.eq.assert_called_once_with("folder_id", "new-folder")
                files.delete.assert_not_called()
                rpc.assert_not_called()

    def test_rejection_preserves_a_referenced_folder_or_failed_lookup(self):
        for rows, lookup_error in (((dict(CREATED_EVENT, slug="another-event"),), None),
                                   ((), ReadTimeout("lookup failed"))):
            with self.subTest(rows=rows, lookup_error=lookup_error):
                response, _, rpc, files, _ = self.create_event(
                    insert_error=APIError({"code": "23505"}),
                    folder_rows=rows, lookup_error=lookup_error,
                )
                self.assertEqual(response.status_code, 409)
                self.assertIn("Verifică manual folderul", response.json()["detail"])
                files.delete.assert_not_called()
                rpc.assert_not_called()

    def test_mismatched_event_cannot_be_activated_during_reconciliation(self):
        for field, value in (("location_id", 8), ("folder_id", "old-folder"), ("slug", "other-event")):
            with self.subTest(field=field):
                row = dict(CREATED_EVENT, **{field: value})
                response, _, rpc, files, _ = self.create_event(insert_rows=(row,), folder_rows=(row,))
                self.assertEqual(response.status_code, 503)
                files.delete.assert_not_called()
                rpc.assert_not_called()

    def test_existing_slug_stops_retry_before_creating_another_folder(self):
        response, table, rpc, files, _ = self.create_event(existing=({"id": 2},))
        self.assertEqual(response.status_code, 409)
        table.insert.assert_not_called()
        files.create.assert_not_called()
        files.delete.assert_not_called()
        rpc.assert_not_called()

    def test_unknown_folder_creation_does_not_insert_or_delete(self):
        for folder_id, error in ((None, None), ("location-folder", None),
                                 (None, ReadTimeout("folder response lost"))):
            with self.subTest(folder_id=folder_id, error=error):
                response, table, rpc, files, _ = self.create_event(drive_folder=folder_id, drive_error=error)
                self.assertEqual(response.status_code, 503)
                table.insert.assert_not_called()
                files.delete.assert_not_called()
                rpc.assert_not_called()

    def test_concurrent_http_requests_each_use_database_rpc(self):
        # This verifies routing only; actual row locking needs PostgreSQL.
        db = Mock()
        called = []
        lock = threading.Lock()

        def execute():
            with lock:
                called.append(1)
            return SimpleNamespace(data={"result": "activated"})

        db.rpc.return_value.execute.side_effect = execute
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(events, "get_supabase", return_value=db)):
            def activate(slug):
                with TestClient(app) as client:
                    return client.post(f"/api/events/{slug}/activate?location_slug=venue", headers=ADMIN)
            with ThreadPoolExecutor(max_workers=2) as pool:
                responses = list(pool.map(activate, ("event-a", "event-b")))
        self.assertEqual([r.status_code for r in responses], [200, 200])
        self.assertEqual(len(called), 2)
        db.table.assert_not_called()

    def test_requests_for_different_locations_are_not_locked_in_python(self):
        db = Mock()
        first_started = threading.Event()
        release_first = threading.Event()

        def rpc(name, params):
            call = Mock()
            if params["p_location_slug"] == "venue-a":
                def slow():
                    first_started.set()
                    if not release_first.wait(2):
                        raise RuntimeError("test timed out")
                    return SimpleNamespace(data={"result": "activated"})
                call.execute.side_effect = slow
            else:
                call.execute.return_value = SimpleNamespace(data={"result": "activated"})
            return call

        db.rpc.side_effect = rpc
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(events, "get_supabase", return_value=db)):
            def activate(slug, venue):
                with TestClient(app) as client:
                    return client.post(
                        f"/api/events/{slug}/activate?location_slug={venue}", headers=ADMIN
                    )
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(activate, "event-a", "venue-a")
                try:
                    self.assertTrue(first_started.wait(1))
                    second = pool.submit(activate, "event-b", "venue-b")
                    self.assertEqual(second.result(timeout=1).status_code, 200)
                finally:
                    release_first.set()
                self.assertEqual(first.result(timeout=1).status_code, 200)

    def test_master_qr_uses_current_active_event_after_activation(self):
        db = Mock()
        location_table = Mock()
        event_table = Mock()
        db.table.side_effect = lambda name: (
            location_table if name == "locations" else event_table
        )
        location_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = (
            SimpleNamespace(data=[{"id": 9}])
        )
        event_query = event_table.select.return_value.eq.return_value.eq.return_value.limit.return_value
        event_query.execute.side_effect = [
            SimpleNamespace(data=[{"id": 1, "slug": "event-a"}]),
            SimpleNamespace(data=[{"id": 2, "slug": "event-b"}]),
        ]
        db.rpc.return_value.execute.return_value = SimpleNamespace(data={"result": "activated"})
        with (patch.dict(os.environ, TEST_ENV),
              patch.object(deps, "ADMIN_PASSWORD", TEST_ENV["ADMIN_PASSWORD"]),
              patch.object(locations, "get_supabase", return_value=db),
              patch.object(events, "get_supabase", return_value=db)):
            first = locations.master_redirect_location("venue", location_token(9))
            events.activate_event("event-b", "venue")
            second = locations.master_redirect_location("venue", location_token(9))
        with patch.dict(os.environ, TEST_ENV):
            self.assertEqual(first.headers["location"], f"/event/event-a?access={event_token(1)}")
            self.assertEqual(second.headers["location"], f"/event/event-b?access={event_token(2)}")


if __name__ == "__main__":
    unittest.main()
