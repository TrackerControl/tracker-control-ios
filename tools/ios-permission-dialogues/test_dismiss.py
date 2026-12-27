import unittest
import urllib.error
import io
from unittest.mock import AsyncMock, Mock, patch

import runner
from pymobiledevice3.exceptions import AlreadyMountedError

from dismiss import NOTIFICATION_BODY, dismiss_alerts, is_permission_alert


class FakeAgent:
    def __init__(self, alerts):
        self.alerts = list(alerts)
        self.dismissed = 0

    def request(self, method, path, body=None):
        if method == "POST" and path == "/session":
            return {"sessionId": "test"}
        if method == "GET" and path.endswith("/text"):
            if not self.alerts:
                raise urllib.error.HTTPError(path, 404, "no such alert", {}, io.BytesIO())
            return {"value": self.alerts[0]}
        if method == "POST" and path.endswith("/dismiss"):
            self.alerts.pop(0)
            self.dismissed += 1
        return {"value": None}


class RunnerTests(unittest.IsolatedAsyncioTestCase):
    async def test_mount_precedes_runner_and_existing_mount_is_reused(self):
        device = Mock(product_version="16.7.11")
        for result in (None, AlreadyMountedError()):
            events = []

            async def mount(phone):
                self.assertIs(phone, device)
                events.append("mount")
                if result:
                    raise result

            with patch.object(runner, "auto_mount_developer", mount), \
                 patch.object(runner.xcuitest.TestConfig, "create_for", new_callable=AsyncMock), \
                 patch.object(runner.xcuitest, "XCUITestService") as service:
                service.return_value.run = AsyncMock(side_effect=lambda cfg: events.append("run"))
                await runner.run_on_device(device, "test.runner")
                self.assertEqual(events, ["mount", "run"])

    async def test_mount_failure_prevents_launch(self):
        with patch.object(runner, "auto_mount_developer", side_effect=OSError("mount failed")), \
             patch.object(runner.xcuitest, "XCUITestService") as service:
            with self.assertRaisesRegex(OSError, "mount failed"):
                await runner.run_on_device(Mock(product_version="16.7.11"), "test.runner")
            service.assert_not_called()


class DismissTests(unittest.TestCase):
    def test_recognised_system_permissions(self):
        cases = [
            "“Example” Would Like to Send You Notifications\n" + NOTIFICATION_BODY,
            "Allow “Example” to use your location?\nReason",
            "“Example” Would Like to Use Bluetooth\nReason",
            "Turn On Bluetooth to Allow “Example” to Connect to Accessories",
            "“Example” Would Like to Access the Camera\nReason",
            "“Example” Would Like to Access Your Photos\nReason",
        ]
        for case in cases:
            with self.subTest(case=case):
                self.assertTrue(is_permission_alert(case))

    def test_empty_backlog(self):
        client = FakeAgent([])
        self.assertEqual(dismiss_alerts(client, 10), (0, None))

    def test_stops_before_unrecognised_alert(self):
        notification = "“Example” Would Like to Send You Notifications\n" + NOTIFICATION_BODY
        client = FakeAgent([notification, "Unexpected app dialog"])
        self.assertEqual(dismiss_alerts(client, 10), (1, "Unexpected app dialog"))
        self.assertEqual(client.dismissed, 1)


if __name__ == "__main__":
    unittest.main()
