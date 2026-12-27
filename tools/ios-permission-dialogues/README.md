# iOS permission dialogue cleanup

This one-shot helper dismisses recognised iOS permission dialogues after an app's observation window. It starts an already installed WebDriverAgent runner over USB, dismisses queued prompts with the alert's denial action, then stops the runner. It stops when it encounters a dialogue it does not recognise.

The helper was validated on an iPhone X with iOS 16.7.11 using an independently signed WebDriverAgent v12 runner. It uses `pymobiledevice3` and `iproxy`. The runner must already be installed on the device. Its bundle ID and the device UDID are supplied at runtime. No Apple Developer team or credentials are required by the helper. The local test used ad hoc signing on a jailbroken device.

Install `uv` and `iproxy` (libimobiledevice), then set up the Python environment with `uv sync` in this directory. Run this command **after** the 30-second app observation and after stopping the observed app, before moving on to the next app.

```sh
uv run python dismiss.py --udid "$IPHONE_UDID" --runner-bundle-id "$WDA_RUNNER_BUNDLE_ID"
```

`--port`, `--limit`, and `--retries` are optional. The default local port is 18100. The helper uses WebDriverAgent's `GET /alert/text` and `POST /alert/dismiss` endpoints. It recognises the notification, location, Bluetooth, camera, and Photos wording observed in the study. An unfamiliar or differently localised alert remains on screen and is reported for review. A failed runner startup returns a non-zero status so the caller can log it without changing the app's scan result.

Run the focused checks with `uv run python -m unittest -v test_dismiss.py`.
