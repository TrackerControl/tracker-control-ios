"""One-shot cleanup of recognised iOS permission prompts after a measurement window."""

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

NOTIFICATION_BODY = (
    "Notifications may include alerts, sounds and icon badges. "
    "These can be configured in Settings."
)


def is_permission_alert(message):
    if not isinstance(message, str):
        return False
    notification = message.endswith("Would Like to Send You Notifications\n" + NOTIFICATION_BODY)
    location = re.match(r"^Allow .+ to use your location\?\n", message) is not None
    bluetooth = re.match(r"^“.+” Would Like to Use Bluetooth\n", message) is not None
    bluetooth_power = message.startswith("Turn On Bluetooth to Allow “")
    camera = re.match(r"^“.+” Would Like to Access the Camera(?:\n|$)", message) is not None
    photos = re.match(r"^“.+” Would Like to Access Your Photos(?:\n|$)", message) is not None
    return any((notification, location, bluetooth, bluetooth_power, camera, photos))


class WebDriverAgent:
    def __init__(self, port):
        self.base = f"http://127.0.0.1:{port}"

    def request(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(
            self.base + path,
            data=data,
            headers={"Content-Type": "application/json"},
            method=method,
        )
        with urllib.request.urlopen(request, timeout=8) as response:
            return json.load(response)


def dismiss_alerts(client, limit):
    session = client.request("POST", "/session", {"capabilities": {"alwaysMatch": {}}})["sessionId"]
    alert_path = f"/session/{session}/alert"
    dismissed = 0
    stopped_at = None
    try:
        for _ in range(limit):
            try:
                message = client.request("GET", alert_path + "/text")["value"]
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    error.close()
                    break
                raise
            if not is_permission_alert(message):
                stopped_at = message.splitlines()[0][:100]
                break
            client.request("POST", alert_path + "/dismiss", {})
            dismissed += 1
    finally:
        try:
            client.request("DELETE", f"/session/{session}")
        except (OSError, ValueError):
            pass
    return dismissed, stopped_at


def stop_process(process):
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def run_once(arguments):
    device_list = subprocess.run(
        ["idevice_id", "-l"], capture_output=True, text=True, timeout=10
    )
    device_list.check_returncode()
    connected = device_list.stdout.splitlines()
    if arguments.udid not in connected:
        raise RuntimeError(f"iPhone {arguments.udid} is not connected over USB")

    client = WebDriverAgent(arguments.port)
    runner_command = [
        sys.executable,
        str(Path(__file__).with_name("runner.py")),
        "--udid", arguments.udid,
        "--runner-bundle-id", arguments.runner_bundle_id,
    ]
    proxy_command = ["iproxy", "-u", arguments.udid, f"{arguments.port}:8100"]

    for attempt in range(arguments.retries):
        proxy = subprocess.Popen(proxy_command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        runner = None
        try:
            runner = subprocess.Popen(runner_command, stdout=subprocess.DEVNULL)
            for _ in range(45):
                if runner.poll() is not None or proxy.poll() is not None:
                    raise RuntimeError("WebDriverAgent or iproxy exited during startup")
                try:
                    ready = client.request("GET", "/status").get("value", {}).get("ready")
                except (OSError, ValueError):
                    ready = False
                if ready and proxy.poll() is None:
                    break
                time.sleep(1)
            else:
                raise TimeoutError("WebDriverAgent did not become ready")
        except (OSError, RuntimeError):
            if attempt == arguments.retries - 1:
                raise
        else:
            return dismiss_alerts(client, arguments.limit)
        finally:
            if runner is not None:
                stop_process(runner)
            stop_process(proxy)
        time.sleep(3)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--udid", required=True)
    parser.add_argument("--runner-bundle-id", required=True)
    parser.add_argument("--port", type=int, default=18100)
    parser.add_argument("--limit", type=int, default=500)
    parser.add_argument("--retries", type=int, default=3)
    arguments = parser.parse_args()
    if not (1 <= arguments.port <= 65535 and arguments.limit > 0 and arguments.retries > 0):
        parser.error("port must be valid; limit and retries must be positive")
    count, unknown = run_once(arguments)
    print(f"Dismissed {count} permission prompts")
    if unknown is not None:
        print(f"Stopped at an unrecognised alert: {unknown}")
