"""Exercise the actual one-shot queue with a fake phone and no network access."""

from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


def executable(path, commands):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\n" + commands)
    path.chmod(0o755)


class QueueTests(unittest.TestCase):
    def run_job(self, enabled):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        queue = root / "analyser"
        (queue / "ipas").mkdir(parents=True)
        (queue / "ipas/example.ipa").touch()
        (queue / "url").touch()
        (queue / "helpers").mkdir()
        for name in ("processQueue.sh", "helpers/ios_uninstall_all.sh"):
            shutil.copy(ROOT / "analyser" / name, queue / name)
        executable(queue / "node", """
            case "$1" in
                postgresQueue.js) echo 'example token' ;;
                ./trackerscan_to_analysis.js) echo '{}' > "$4" ;;
            esac
        """)
        executable(queue / "ideviceinstaller", """
            case "$1" in
                --help) echo COMMANDS: ;;
                list) printf 'BundleID, Version\\ntest.runner, 1\\nother, 1\\n' ;;
                *) echo "$1 $2" >> events ;;
            esac
        """)
        executable(queue / "curl", "echo upload >> events")
        executable(root / "tools/ios-permission-dialogues/.venv/bin/python", """
            echo "cleanup $2 $3 $4 $5 $UPLOAD_PASSWORD" >> events
            exit 1
        """)
        env = dict(PATH=f"{queue}:/usr/bin:/bin", HOME=str(root), RUN_ONCE="1",
                   UPLOAD_PASSWORD="secret", ANALYSER_DATABASE_URL_FILE="./url",
                   TRACKERSCAN_CMD="echo", CLEAN_IOS_STAGING="0", LIVE_LOG="0",
                   IPHONE_UDID="phone", WDA_RUNNER_BUNDLE_ID="test.runner" if enabled else "")
        result = subprocess.run(["bash", "processQueue.sh"], cwd=queue, env=env,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return (queue / "events").read_text().splitlines()

    def test_cleanup_failure_preserves_result_and_runner(self):
        self.assertEqual(self.run_job(True), [
            "install ./ipas/example.ipa", "uninstall example",
            "cleanup --udid phone --runner-bundle-id test.runner ",
            "upload", "uninstall other",
        ])

    def test_disabled_keeps_original_queue_behaviour(self):
        self.assertEqual(self.run_job(False), [
            "install ./ipas/example.ipa", "uninstall example",
            "upload", "uninstall test.runner", "uninstall other",
        ])
