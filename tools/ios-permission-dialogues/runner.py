"""Launch an installed WebDriverAgent runner on iOS 16 without Xcode."""

import argparse
import asyncio

from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.dvt.testmanaged import xcuitest


generate_launch_args = xcuitest._generate_launch_args


def launch_args_without_checker(*args, **kwargs):
    app_args, environment, options = generate_launch_args(*args, **kwargs)
    # This optional Xcode diagnostic library is absent from the standalone iOS 16 image.
    environment.pop("DYLD_INSERT_LIBRARIES", None)
    return app_args, environment, options


xcuitest._generate_launch_args = launch_args_without_checker


async def run(udid, runner_bundle_id):
    async with await create_using_usbmux(serial=udid) as device:
        config = await xcuitest.TestConfig.create_for(device, runner_bundle_id=runner_bundle_id)
        await xcuitest.XCUITestService(device).run(config)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--udid", required=True)
    parser.add_argument("--runner-bundle-id", required=True)
    arguments = parser.parse_args()
    asyncio.run(run(arguments.udid, arguments.runner_bundle_id))
