#!/usr/bin/env bash
# Manual check of the public Cloudflare rule. No credentials required.
set -euo pipefail

url=https://ios.trackercontrol.org/tracker/adjust
failed=0
check() {
  local expected=$1 agent=$2 status
  status=$(curl --silent --show-error --max-time 25 --output /dev/null \
    --write-out '%{http_code}' --user-agent "$agent/1.0" "$url")
  printf '%-25s %s (expected %s)\n' "$agent" "$status" "$expected"
  if [[ "$status" != "$expected" ]]; then failed=1; fi
}

for agent in ElevenlabsCrawler BacklinksExtendedBot Claude-SearchBot SERankingBacklinksBot \
             ShapBot AhrefsBot KeenableBot SemrushBot MJ12bot Epochal-Search; do
  check 403 "$agent"
done
for agent in Googlebot bingbot Applebot; do
  check 200 "$agent"
done
exit "$failed"
