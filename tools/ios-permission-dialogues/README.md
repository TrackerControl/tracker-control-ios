# iOS permission dialogue cleanup

The analyser can dismiss queued iOS permission dialogues after it successfully uninstalls an analysed app. Both analysis modes use this step. The queue keeps the configured WebDriverAgent runner installed between jobs. A cleanup failure is logged and the queue still uploads the analysis result.

## Queue setup

Use a paired iOS 16 test phone with Developer Mode enabled and a signed WebDriverAgent runner already installed. The original study used WebDriverAgent v12 on an iPhone X running iOS 16.7.11. Install `uv`, `idevice_id` and `iproxy` on the host. Run `uv sync --locked` in this directory as the analyser user. Set these values in `analyser/.env` and restart the analyser service.

```sh
IPHONE_UDID=your-usb-device-id
WDA_RUNNER_BUNDLE_ID=your.installed.runner.xctrunner
```

Use the same phone as the queue's installer. Leave `WDA_RUNNER_BUNDLE_ID` empty to disable cleanup. The runner checks for a mounted developer image before each launch. If missing, `pymobiledevice3` uses the image for the phone's iOS major and minor version from Xcode or its local cache. On a cache miss it downloads the image and signature from [DeveloperDiskImage](https://github.com/doronz88/DeveloperDiskImage) into the analyser user's home directory. The first download requires network access. The helper leaves the image mounted.

## Standalone check

With both variables set in your shell, run this from the helper directory while the phone is idle.

```sh
uv run python dismiss.py --udid "$IPHONE_UDID" --runner-bundle-id "$WDA_RUNNER_BUNDLE_ID"
```

`--port`, `--limit`, and `--retries` are optional. The default local port is 18100. The helper uses WebDriverAgent's `GET /alert/text` and `POST /alert/dismiss` endpoints. It recognises the notification, location, Bluetooth, camera, and Photos wording observed in the study. An unfamiliar or differently localised alert remains on screen and is reported for review. A failed runner startup returns a non-zero status so the caller can log it without changing the app's scan result.

Run the focused checks with `uv run --locked python -m unittest -v`.
