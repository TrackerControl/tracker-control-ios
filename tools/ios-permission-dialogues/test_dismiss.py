import unittest
import urllib.error
import io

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
